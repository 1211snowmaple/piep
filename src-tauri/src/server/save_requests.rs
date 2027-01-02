//! 携帯からの作品の保存の依頼と、端末ごとの許可。
//!
//! 棚の写しは送信のたびに入れ替わるので、依頼は棚の外（サーバーの状態の DB）に置く。
//! 依頼は端末と棚に結び、同じ端末が同じ作品を頼み直したら一つの行にまとめる。

use super::standalone::{ScheduledUpdates, ServerPaths};
use super::store::{db_error, now_ms, ServerStore};
use crate::library::protocol::Id;
use crate::work_url::WorkUrl;
use piep_mobile_api::MobileSaveRequest;
use rusqlite::{params, Connection, OptionalExtension, Row};
use std::sync::{Arc, OnceLock};

pub(super) const SAVE_TABLES: &str = "
    CREATE TABLE IF NOT EXISTS save_grants (
        device_id TEXT PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS save_requests (
        device_id TEXT NOT NULL,
        library_id TEXT NOT NULL,
        source TEXT NOT NULL,
        source_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        title TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, library_id, source, source_id),
        UNIQUE (device_id, request_id)
    );";

/// 一台が終わりを待てる依頼の数。一つの一覧を丸ごと頼める。
const MAX_WAITING: i64 = piep_mobile_api::MAX_WORK_KEYS as i64;
/// 一度に返す依頼の数。待っている分はいつも全部入る。
const LISTED: i64 = MAX_WAITING;
/// 携帯が付けた題を覚える長さ。
const MAX_TITLE_CHARS: usize = 200;
/// 終わった依頼を残す長さ。
const KEEP_FINISHED_MS: i64 = 30 * 24 * 60 * 60 * 1_000;

const COLUMNS: &str =
    "request_id, source, source_id, status, reason, title, created_at, updated_at";

/// 取得元と作品 ID。携帯の URL は、この形に直してから扱う。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Work {
    pub source: String,
    pub source_id: String,
}

impl Work {
    pub(super) fn from_url(url: &str) -> Option<Self> {
        let (source, source_id) = match crate::work_url::classify_work_url(url)? {
            WorkUrl::PixivNovel(id) => ("pixiv", id),
            WorkUrl::FanboxPost(id) => ("fanbox", id),
        };
        Some(Self {
            source: source.into(),
            source_id,
        })
    }
}

/// 管理画面に出す依頼。どの端末が頼んだかを添える。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AdminSave {
    device: String,
    /// 登録を解除した端末なら空。
    device_name: Option<String>,
    #[serde(flatten)]
    request: MobileSaveRequest,
}

/// 済んだ依頼。
#[derive(Debug)]
pub(super) struct Finished {
    /// 一覧に出る、済んだ時刻。
    pub at: i64,
    /// 待っていた端末と、その一覧に出る題。
    pub phones: Vec<(String, Option<String>)>,
}

#[derive(Debug, PartialEq)]
pub(super) enum Accepted {
    Request(MobileSaveRequest),
    NotAllowed,
    /// 同じ依頼 ID で、別の作品を頼んでいる。
    Reused,
    TooMany,
}

fn request(row: &Row) -> rusqlite::Result<MobileSaveRequest> {
    Ok(MobileSaveRequest {
        request_id: row.get(0)?,
        source: row.get(1)?,
        source_id: row.get(2)?,
        status: row.get(3)?,
        reason: row.get(4)?,
        title: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

fn allowed(conn: &Connection, device: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM save_grants WHERE device_id = ?1)",
        [device],
        |row| row.get(0),
    )
}

/// 端末の許可を外し、まだ終わっていない依頼を取り下げる。
pub(super) fn withdraw(conn: &Connection, device: &str) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM save_grants WHERE device_id = ?1", [device])?;
    conn.execute(
        "DELETE FROM save_requests
         WHERE device_id = ?1 AND status IN ('accepted', 'saving')",
        [device],
    )?;
    Ok(())
}

impl ServerStore {
    /// 携帯に保存を頼む許可を付け外しする。
    pub(super) fn allow_saves(&self, device: &str, allow: bool) -> Result<(), String> {
        let mut conn = self.connection()?;
        let tx = conn.transaction().map_err(db_error)?;
        if allow {
            tx.execute(
                "INSERT OR IGNORE INTO save_grants (device_id) VALUES (?1)",
                [device],
            )
            .map(drop)
        } else {
            withdraw(&tx, device)
        }
        .map_err(db_error)?;
        tx.commit().map_err(db_error)
    }

    pub(super) fn may_request_saves(&self, device: &str) -> Result<bool, String> {
        allowed(&*self.connection()?, device).map_err(db_error)
    }
}

/// 配っている棚の、保存の依頼の窓口。HTTP の口が置き、定期の確認と同じ係が順に片付ける。
pub(crate) struct SaveDesk {
    store: Arc<ServerStore>,
    library: String,
    /// 新しい依頼が届いた知らせ。
    pub(super) arrived: tokio::sync::Notify,
    /// 同じ係が行う更新確認。起動の確認が済むまでは無い。
    pub(super) updates: OnceLock<Arc<ScheduledUpdates>>,
    /// 自動保存の設定を書く所。
    pub(super) paths: OnceLock<ServerPaths>,
}

impl SaveDesk {
    pub(super) fn new(store: Arc<ServerStore>, library: Id) -> Self {
        Self {
            store,
            library: library.get().to_string(),
            arrived: tokio::sync::Notify::new(),
            updates: OnceLock::new(),
            paths: OnceLock::new(),
        }
    }

    /// 自動保存の設定を変えたことを、管理画面の記録に残す。
    pub(super) fn audit_schedule(&self, detail: &str) {
        self.store.audit(
            "updates",
            "自動保存の設定",
            "携帯",
            None,
            true,
            Some(detail),
        );
    }

    pub(super) fn allowed(&self, device: &str) -> Result<bool, String> {
        self.store.may_request_saves(device)
    }

    pub(super) fn accept(
        &self,
        device: &str,
        request_id: uuid::Uuid,
        work: &Work,
        title: Option<&str>,
    ) -> Result<Accepted, String> {
        let title = title
            .map(|title| {
                let words: Vec<_> = title
                    .split(|c: char| c.is_whitespace() || c.is_control())
                    .filter(|word| !word.is_empty())
                    .collect();
                words.join(" ").chars().take(MAX_TITLE_CHARS).collect()
            })
            .filter(|title: &String| !title.is_empty());
        let accepted = self
            .record(device, &request_id.to_string(), work, title.as_deref())
            .map_err(db_error)?;
        if matches!(accepted, Accepted::Request(_)) {
            self.arrived.notify_one();
        }
        Ok(accepted)
    }

    fn record(
        &self,
        device: &str,
        request_id: &str,
        work: &Work,
        title: Option<&str>,
    ) -> rusqlite::Result<Accepted> {
        let mut conn = self
            .store
            .connection()
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        let tx = conn.transaction()?;
        if !allowed(&tx, device)? {
            return Ok(Accepted::NotAllowed);
        }
        let earlier = tx
            .query_row(
                &format!(
                    "SELECT {COLUMNS}, library_id FROM save_requests
                     WHERE device_id = ?1 AND request_id = ?2"
                ),
                [device, request_id],
                |row| Ok((request(row)?, row.get::<_, String>(8)?)),
            )
            .optional()?;
        if let Some((earlier, library)) = earlier {
            let same = library == self.library
                && earlier.source == work.source
                && earlier.source_id == work.source_id;
            return Ok(if same {
                Accepted::Request(earlier)
            } else {
                Accepted::Reused
            });
        }
        let now = now_ms();
        tx.execute(
            "DELETE FROM save_requests
             WHERE status IN ('saved', 'attention') AND updated_at < ?1",
            [now - KEEP_FINISHED_MS],
        )?;
        // 同じ作品の頼み直しは行を増やさないので、上限に数えない。
        let waiting: i64 = tx.query_row(
            "SELECT count(*) FROM save_requests
             WHERE device_id = ?1 AND status IN ('accepted', 'saving')
               AND NOT (library_id = ?2 AND source = ?3 AND source_id = ?4)",
            [device, &self.library, &work.source, &work.source_id],
            |row| row.get(0),
        )?;
        if waiting >= MAX_WAITING {
            return Ok(Accepted::TooMany);
        }
        // 保存している最中の頼み直しは、その結果を待つ。
        let accepted = tx.query_row(
            &format!(
                "INSERT INTO save_requests
                   (device_id, library_id, source, source_id, request_id, status, title, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'accepted', ?7, ?6, ?6)
                 ON CONFLICT (device_id, library_id, source, source_id) DO UPDATE SET
                   request_id = excluded.request_id,
                   status = CASE status WHEN 'saving' THEN 'saving' ELSE 'accepted' END,
                   reason = NULL,
                   title = COALESCE(title, excluded.title),
                   created_at = excluded.created_at,
                   updated_at = excluded.updated_at
                 RETURNING {COLUMNS}"
            ),
            params![device, self.library, work.source, work.source_id, request_id, now, title],
            request,
        )?;
        tx.commit()?;
        Ok(Accepted::Request(accepted))
    }

    /// この端末がこの棚に出した依頼を、待っているものを先に、新しい順に返す。
    pub(super) fn list(&self, device: &str) -> Result<Vec<MobileSaveRequest>, String> {
        let conn = self.store.connection()?;
        let mut statement = conn
            .prepare(&format!(
                "SELECT {COLUMNS} FROM save_requests WHERE device_id = ?1 AND library_id = ?2
                 ORDER BY status IN ('accepted', 'saving') DESC, created_at DESC, rowid DESC
                 LIMIT {LISTED}"
            ))
            .map_err(db_error)?;
        let rows = statement
            .query_map([device, &self.library], request)
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db_error)
    }

    /// どの端末の依頼も、進行中・失敗・保存済みの順に、それぞれ新しい順で返す。
    pub(super) fn list_all(&self) -> Result<Vec<AdminSave>, String> {
        let conn = self.store.connection()?;
        let mut statement = conn
            .prepare(&format!(
                "SELECT {COLUMNS}, device_id, (SELECT name FROM devices WHERE id = device_id)
                 FROM save_requests WHERE library_id = ?1
                 ORDER BY CASE status WHEN 'saving' THEN 0 WHEN 'accepted' THEN 1
                                      WHEN 'attention' THEN 2 ELSE 3 END,
                          updated_at DESC, rowid DESC
                 LIMIT {LISTED}"
            ))
            .map_err(db_error)?;
        let rows = statement
            .query_map([&self.library], |row| {
                Ok(AdminSave {
                    request: request(row)?,
                    device: row.get(8)?,
                    device_name: row.get(9)?,
                })
            })
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db_error)
    }

    /// 失敗したか、一部が欠けた依頼を待ち行列に戻す。許可を外した端末の分は戻さない。戻したかを返す。
    pub(super) fn retry(&self, device: &str, request: &str) -> Result<bool, String> {
        let changed = self
            .store
            .connection()?
            .execute(
                "UPDATE save_requests SET status = 'accepted', reason = NULL, updated_at = ?4
                 WHERE device_id = ?1 AND library_id = ?2 AND request_id = ?3
                   AND (status = 'attention' OR (status = 'saved' AND reason = 'incomplete'))
                   AND EXISTS (SELECT 1 FROM save_grants WHERE device_id = ?1)",
                params![device, self.library, request, now_ms()],
            )
            .map_err(db_error)?;
        if changed > 0 {
            self.arrived.notify_one();
        }
        Ok(changed > 0)
    }

    /// この端末がこの棚に出した依頼のうち、保存している最中でないものを取り下げる。
    pub(super) fn withdraw(&self, device: &str, requests: &[String]) -> Result<(), String> {
        let mut conn = self.store.connection()?;
        let tx = conn.transaction().map_err(db_error)?;
        for request in requests {
            tx.execute(
                "DELETE FROM save_requests
                 WHERE device_id = ?1 AND library_id = ?2 AND request_id = ?3
                   AND status <> 'saving'",
                [device, &self.library, request],
            )
            .map_err(db_error)?;
        }
        tx.commit().map_err(db_error)
    }

    /// いちばん古い依頼の作品。途中で止まったものも含む。
    pub(super) fn next(&self) -> Result<Option<Work>, String> {
        self.store
            .connection()?
            .query_row(
                "SELECT source, source_id FROM save_requests
                 WHERE library_id = ?1 AND status IN ('accepted', 'saving')
                 ORDER BY created_at, rowid LIMIT 1",
                [&self.library],
                |row| {
                    Ok(Work {
                        source: row.get(0)?,
                        source_id: row.get(1)?,
                    })
                },
            )
            .optional()
            .map_err(db_error)
    }

    /// 同じ作品を待っている端末の依頼を、まとめて「保存中」にする。
    pub(super) fn begin(&self, work: &Work) -> Result<(), String> {
        self.mark(work, "accepted", "saving", None, None).map(drop)
    }

    /// 結果を書く。
    pub(super) fn finish(
        &self,
        work: &Work,
        status: &str,
        reason: Option<&str>,
        title: Option<&str>,
    ) -> Result<Finished, String> {
        self.mark(work, "saving", status, reason, title)
    }

    fn mark(
        &self,
        work: &Work,
        from: &str,
        to: &str,
        reason: Option<&str>,
        title: Option<&str>,
    ) -> Result<Finished, String> {
        let at = now_ms();
        let conn = self.store.connection()?;
        let mut statement = conn
            .prepare(
                "UPDATE save_requests
                 SET status = ?5, reason = ?6, title = COALESCE(?7, title), updated_at = ?8
                 WHERE library_id = ?1 AND source = ?2 AND source_id = ?3 AND status = ?4
                 RETURNING device_id, title",
            )
            .map_err(db_error)?;
        let phones = statement
            .query_map(
                params![
                    self.library,
                    work.source,
                    work.source_id,
                    from,
                    to,
                    reason,
                    title,
                    at
                ],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(db_error)?;
        let phones = phones.collect::<rusqlite::Result<_>>().map_err(db_error)?;
        Ok(Finished { at, phones })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn desk() -> (tempfile::TempDir, SaveDesk) {
        let root = tempfile::tempdir().unwrap();
        let store = Arc::new(ServerStore::open(&root.path().join("state.db")).unwrap());
        store.allow_saves("phone", true).unwrap();
        let library = Id::new(uuid::Uuid::now_v7()).unwrap();
        (root, SaveDesk::new(store, library))
    }

    fn work(id: &str) -> Work {
        Work {
            source: "pixiv".into(),
            source_id: id.into(),
        }
    }

    fn accept(desk: &SaveDesk, device: &str, id: uuid::Uuid, key: &str) -> MobileSaveRequest {
        match desk.accept(device, id, &work(key), None).unwrap() {
            Accepted::Request(request) => request,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_resent_request_is_the_same_request() {
        let (_root, desk) = desk();
        let id = uuid::Uuid::now_v7();
        let first = accept(&desk, "phone", id, "1");
        assert_eq!(first.status, "accepted");
        desk.begin(&work("1")).unwrap();
        desk.finish(&work("1"), "saved", None, Some("題")).unwrap();
        // 応答が届かずに送り直しても、結果が返り、もう一度は保存しない。
        let again = accept(&desk, "phone", id, "1");
        assert_eq!(
            (again.status.as_str(), again.title.as_deref()),
            ("saved", Some("題"))
        );
        assert_eq!(desk.next().unwrap(), None);
        assert_eq!(
            desk.accept("phone", id, &work("2"), None).unwrap(),
            Accepted::Reused
        );
        // 新しい依頼 ID なら頼み直しで、行は増えない。
        let retry = accept(&desk, "phone", uuid::Uuid::now_v7(), "1");
        assert_eq!(retry.status, "accepted");
        assert_eq!(desk.list("phone").unwrap(), [retry]);
    }

    #[test]
    fn a_phone_withdraws_its_own_requests_but_not_the_one_being_saved() {
        let (_root, desk) = desk();
        desk.store.allow_saves("other", true).unwrap();
        let [saving, waiting, theirs] = [("phone", "1"), ("phone", "2"), ("other", "3")]
            .map(|(device, key)| accept(&desk, device, uuid::Uuid::now_v7(), key).request_id);
        desk.begin(&work("1")).unwrap();
        desk.withdraw("phone", &[saving.clone(), waiting, theirs])
            .unwrap();
        let left = |device| {
            let listed = desk.list(device).unwrap().into_iter();
            listed.map(|item| item.source_id).collect::<Vec<_>>()
        };
        assert_eq!(left("phone"), ["1"]);
        assert_eq!(left("other"), ["3"]);
        // 済んだ依頼は一覧から消せる。
        desk.finish(&work("1"), "attention", Some("failed"), None)
            .unwrap();
        desk.withdraw("phone", &[saving]).unwrap();
        assert!(left("phone").is_empty());
    }

    #[test]
    fn the_title_seen_on_the_phone_stands_in_until_the_work_is_saved() {
        let (_root, desk) = desk();
        let ask = |key: &str, title: &str| {
            desk.accept("phone", uuid::Uuid::now_v7(), &work(key), Some(title))
                .unwrap();
        };
        ask("1", " 一覧の\n題 ");
        ask("2", &"長".repeat(500));
        ask("3", " ");
        let titles = || {
            let listed = desk.list("phone").unwrap().into_iter();
            listed.map(|item| item.title).collect::<Vec<_>>()
        };
        let long = "長".repeat(MAX_TITLE_CHARS);
        assert_eq!(titles(), [None, Some(long), Some("一覧の 題".into())]);
        desk.begin(&work("1")).unwrap();
        desk.finish(&work("1"), "saved", None, Some("正しい題"))
            .unwrap();
        // 待っているものを先に並べる。頼み直しても、棚の題を一覧の題で上書きしない。
        assert_eq!(titles()[2].as_deref(), Some("正しい題"));
        ask("1", "一覧の題");
        assert_eq!(titles()[0].as_deref(), Some("正しい題"));
    }

    #[test]
    fn phones_waiting_for_one_work_share_its_result_but_not_their_lists() {
        let (_root, desk) = desk();
        desk.store.allow_saves("tablet", true).unwrap();
        accept(&desk, "phone", uuid::Uuid::now_v7(), "1");
        accept(&desk, "tablet", uuid::Uuid::now_v7(), "1");
        accept(&desk, "tablet", uuid::Uuid::now_v7(), "2");
        assert_eq!(desk.next().unwrap(), Some(work("1")));
        desk.begin(&work("1")).unwrap();
        // 途中で止まっても、次の起動で同じ作品から続ける。
        assert_eq!(desk.next().unwrap(), Some(work("1")));
        desk.finish(&work("1"), "attention", Some("missing"), None)
            .unwrap();
        let phone = desk.list("phone").unwrap();
        assert_eq!(phone.len(), 1);
        assert_eq!(phone[0].reason.as_deref(), Some("missing"));
        assert_eq!(desk.list("tablet").unwrap().len(), 2);
        assert_eq!(desk.next().unwrap(), Some(work("2")));
    }

    #[test]
    fn the_admin_sees_every_phone_and_restarts_what_failed() {
        let (_root, desk) = desk();
        desk.store.allow_saves("tablet", true).unwrap();
        let failed = accept(&desk, "phone", uuid::Uuid::now_v7(), "1").request_id;
        desk.begin(&work("1")).unwrap();
        desk.finish(&work("1"), "attention", Some("source_busy"), None)
            .unwrap();
        let saved = accept(&desk, "phone", uuid::Uuid::now_v7(), "2").request_id;
        desk.begin(&work("2")).unwrap();
        desk.finish(&work("2"), "saved", None, None).unwrap();
        accept(&desk, "tablet", uuid::Uuid::now_v7(), "3");
        let listed = || {
            let all = desk.list_all().unwrap().into_iter();
            all.map(|save| (save.device, save.request.source_id))
                .collect::<Vec<_>>()
        };
        let row = |device: &str, key: &str| (device.to_owned(), key.to_owned());
        assert_eq!(
            listed(),
            [row("tablet", "3"), row("phone", "1"), row("phone", "2")]
        );
        // 済んだ依頼と、ほかの端末の依頼はやり直さない。
        assert!(!desk.retry("phone", &saved).unwrap());
        assert!(!desk.retry("tablet", &failed).unwrap());
        assert!(desk.retry("phone", &failed).unwrap());
        let again = desk.list("phone").unwrap();
        assert_eq!(
            (again[0].status.as_str(), &again[0].reason),
            ("accepted", &None)
        );
        desk.begin(&work("1")).unwrap();
        desk.finish(&work("1"), "attention", Some("failed"), None)
            .unwrap();
        desk.store.allow_saves("phone", false).unwrap();
        assert!(!desk.retry("phone", &failed).unwrap());
    }

    #[test]
    fn taking_the_permission_back_withdraws_what_was_not_finished() {
        let (_root, desk) = desk();
        accept(&desk, "phone", uuid::Uuid::now_v7(), "1");
        desk.begin(&work("1")).unwrap();
        desk.finish(&work("1"), "saved", None, None).unwrap();
        accept(&desk, "phone", uuid::Uuid::now_v7(), "2");
        desk.store.allow_saves("phone", false).unwrap();
        assert_eq!(desk.next().unwrap(), None);
        assert_eq!(desk.list("phone").unwrap().len(), 1);
        assert_eq!(
            desk.accept("phone", uuid::Uuid::now_v7(), &work("3"), None)
                .unwrap(),
            Accepted::NotAllowed
        );
    }

    #[test]
    fn one_phone_cannot_pile_up_requests_and_another_shelf_does_not_see_them() {
        let (_root, desk) = desk();
        for key in 0..MAX_WAITING {
            accept(&desk, "phone", uuid::Uuid::now_v7(), &key.to_string());
        }
        assert_eq!(
            desk.accept("phone", uuid::Uuid::now_v7(), &work("999"), None)
                .unwrap(),
            Accepted::TooMany
        );
        accept(&desk, "phone", uuid::Uuid::now_v7(), "0");
        let other = SaveDesk::new(
            Arc::clone(&desk.store),
            Id::new(uuid::Uuid::now_v7()).unwrap(),
        );
        assert_eq!(other.next().unwrap(), None);
        assert!(other.list("phone").unwrap().is_empty());
    }
}
