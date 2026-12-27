//! 携帯とデスクトップ版のアプリへ届ける知らせの置き場。
//!
//! 出来事の仕組み（`standalone_notify`）が、アプリに見せてよい出来事だけをここへ置く。アプリは
//! 自分の都合のよいときに、前に受け取った所の続きを取りに来る。サーバーからアプリへはつながない。
//!
//! 棚の写しは送信のたびに入れ替わるので、保存の依頼と同じくサーバーの状態の DB に置く。

use super::save_requests::Work;
use super::store::{db_error, now_ms, ServerStore};
use crate::library::protocol::Id;
use piep_mobile_api::{MobileNotice, MobileNotices};
use rusqlite::{params, OptionalExtension};
use std::sync::Arc;

pub(super) const NOTICE_TABLES: &str = "
    CREATE TABLE IF NOT EXISTS app_notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        library_id TEXT NOT NULL,
        audience TEXT NOT NULL,
        device_id TEXT,
        topic TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        page TEXT NOT NULL,
        source TEXT,
        source_id TEXT,
        at INTEGER NOT NULL
    );";

/// 知らせを渡す期限。長く電源を切っていた携帯に、古い知らせをまとめて出さない。
const KEEP_MS: i64 = 48 * 60 * 60 * 1_000;
/// 一度に渡す数。越えた分は古いほうを渡さない。
const LISTED: usize = 200;

/// だれに見せるか。管理者（デスクトップ版）には、携帯が頼んだ保存の結果のほかをすべて見せる。
/// 携帯の許可は、置いたときではなく取りに来たときに確かめる。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Audience {
    /// この棚を読める携帯すべて。
    Readers,
    /// 保存と確認を頼む許可のある携帯。
    Savers,
    /// 頼んだ携帯だけ。
    Devices(Vec<String>),
    /// 管理者だけ。
    Admin,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct AppNotice {
    pub audience: Audience,
    /// アプリが受け取り方を分ける種類。
    pub topic: &'static str,
    pub title: &'static str,
    pub text: String,
    /// 押したときに開く画面。
    pub page: &'static str,
    pub work: Option<Work>,
    /// 出来事の時刻（UNIX 時刻のミリ秒）。画面で同じ結果を見たかを、アプリがこれで見分ける。
    pub at: i64,
}

/// 配っている棚の、アプリへの知らせの窓口。
pub(crate) struct NoticeInbox {
    store: Arc<ServerStore>,
    library: String,
}

impl NoticeInbox {
    pub(super) fn new(store: Arc<ServerStore>, library: Id) -> Self {
        Self {
            store,
            library: library.get().to_string(),
        }
    }

    pub(super) fn put(&self, notice: &AppNotice) -> Result<(), String> {
        let (audience, devices) = match &notice.audience {
            Audience::Readers => ("readers", vec![None]),
            Audience::Savers => ("savers", vec![None]),
            Audience::Devices(devices) => ("device", devices.iter().map(Some).collect()),
            Audience::Admin => ("admin", vec![None]),
        };
        let mut conn = self.store.connection()?;
        let tx = conn.transaction().map_err(db_error)?;
        tx.execute(
            "DELETE FROM app_notices WHERE at < ?1",
            [now_ms() - KEEP_MS],
        )
        .map_err(db_error)?;
        for device in devices {
            tx.execute(
                "INSERT INTO app_notices
                   (library_id, audience, device_id, topic, title, text, page, source, source_id, at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    self.library,
                    audience,
                    device,
                    notice.topic,
                    notice.title,
                    notice.text,
                    notice.page,
                    notice.work.as_ref().map(|work| &work.source),
                    notice.work.as_ref().map(|work| &work.source_id),
                    notice.at
                ],
            )
            .map_err(db_error)?;
        }
        tx.commit().map_err(db_error)
    }

    /// `after` より後の、この携帯（`None` なら管理者）に見せてよい知らせ。`after` が無ければ、今の位置だけを返す。
    pub(super) fn list(
        &self,
        device: Option<&str>,
        after: Option<i64>,
    ) -> Result<MobileNotices, String> {
        self.list_at(device, after, now_ms())
    }

    fn list_at(
        &self,
        device: Option<&str>,
        after: Option<i64>,
        now: i64,
    ) -> Result<MobileNotices, String> {
        let mut conn = self.store.connection()?;
        let tx = conn.transaction().map_err(db_error)?;
        // 期限で消した後も番号は戻らないので、行ではなく採番の記録から読む。
        let cursor: i64 = tx
            .query_row(
                "SELECT seq FROM sqlite_sequence WHERE name = 'app_notices'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)?
            .unwrap_or(0);
        let waiting: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM save_requests
                 WHERE device_id = ?1 AND library_id = ?2 AND status IN ('accepted', 'saving'))",
                params![device, self.library],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        // 状態の DB が作り直されると番号が戻る。そのときは今の位置から始め直す。
        let Some(after) = after.filter(|after| *after <= cursor) else {
            return Ok(MobileNotices {
                items: Vec::new(),
                cursor,
                waiting,
            });
        };
        let mut statement = tx
            .prepare(&format!(
                "SELECT id, topic, title, text, page, source, source_id, at FROM app_notices
                 WHERE id > ?1 AND library_id = ?2 AND at >= ?3
                   AND (audience = 'readers'
                     OR ?4 IS NULL AND audience <> 'device'
                     OR audience = 'device' AND device_id = ?4
                     OR audience = 'savers'
                       AND EXISTS(SELECT 1 FROM save_grants WHERE device_id = ?4))
                 ORDER BY id DESC LIMIT {LISTED}"
            ))
            .map_err(db_error)?;
        let rows = statement
            .query_map(params![after, self.library, now - KEEP_MS, device], |row| {
                Ok(MobileNotice {
                    id: row.get(0)?,
                    topic: row.get(1)?,
                    title: row.get(2)?,
                    text: row.get(3)?,
                    page: row.get(4)?,
                    source: row.get(5)?,
                    source_id: row.get(6)?,
                    at: row.get(7)?,
                })
            })
            .map_err(db_error)?;
        let mut items = rows
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(db_error)?;
        items.reverse();
        Ok(MobileNotices {
            items,
            cursor,
            waiting,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inbox() -> (tempfile::TempDir, NoticeInbox) {
        let root = tempfile::tempdir().unwrap();
        let store = Arc::new(ServerStore::open(&root.path().join("state.db")).unwrap());
        let library = Id::new(uuid::Uuid::now_v7()).unwrap();
        (root, NoticeInbox::new(store, library))
    }

    fn notice(audience: Audience, text: &str) -> AppNotice {
        AppNotice {
            audience,
            topic: "works",
            title: "題",
            text: text.into(),
            page: "library",
            work: None,
            at: now_ms(),
        }
    }

    fn texts(inbox: &NoticeInbox, device: &str, after: i64) -> Vec<String> {
        let listed = inbox.list(Some(device), Some(after)).unwrap();
        listed.items.into_iter().map(|item| item.text).collect()
    }

    #[test]
    fn a_phone_starts_from_now_and_then_gets_each_notice_once() {
        let (_root, inbox) = inbox();
        inbox.put(&notice(Audience::Readers, "前")).unwrap();
        let first = inbox.list(Some("phone"), None).unwrap();
        assert!(first.items.is_empty());
        inbox.put(&notice(Audience::Readers, "後")).unwrap();
        let next = inbox.list(Some("phone"), Some(first.cursor)).unwrap();
        assert_eq!(next.items.len(), 1);
        assert_eq!(next.items[0].text, "後");
        assert_eq!(next.cursor, next.items[0].id);
        assert!(texts(&inbox, "phone", next.cursor).is_empty());
        // 作り直されて番号が戻ったサーバーでは、今の位置から始め直す。
        let ahead = inbox.list(Some("phone"), Some(next.cursor + 100)).unwrap();
        assert_eq!((ahead.items.len(), ahead.cursor), (0, next.cursor));
    }

    #[test]
    fn a_notice_reaches_only_the_phones_it_is_for() {
        let (_root, inbox) = inbox();
        inbox.put(&notice(Audience::Readers, "みんな")).unwrap();
        inbox.put(&notice(Audience::Savers, "許可")).unwrap();
        let asked = Audience::Devices(vec!["phone".into(), "tablet".into()]);
        inbox.put(&notice(asked, "頼んだ")).unwrap();
        assert_eq!(texts(&inbox, "phone", 0), ["みんな", "頼んだ"]);
        assert_eq!(texts(&inbox, "other", 0), ["みんな"]);
        inbox.store.allow_saves("other", true).unwrap();
        assert_eq!(texts(&inbox, "other", 0), ["みんな", "許可"]);
        inbox.store.allow_saves("other", false).unwrap();
        assert_eq!(texts(&inbox, "other", 0), ["みんな"]);
        let another = NoticeInbox::new(
            Arc::clone(&inbox.store),
            Id::new(uuid::Uuid::now_v7()).unwrap(),
        );
        assert!(texts(&another, "phone", 0).is_empty());
        // 管理者には、携帯が頼んだ保存の結果のほかをすべて見せる。
        inbox.put(&notice(Audience::Admin, "管理")).unwrap();
        let admin = inbox.list(None, Some(0)).unwrap();
        let admin: Vec<_> = admin.items.into_iter().map(|item| item.text).collect();
        assert_eq!(admin, ["みんな", "許可", "管理"]);
        assert_eq!(texts(&inbox, "other", 0), ["みんな"]);
        // 登録を解除した端末あての知らせは残さない。
        inbox.store.revoke_device("phone").unwrap();
        assert_eq!(texts(&inbox, "phone", 0), ["みんな"]);
    }

    #[test]
    fn old_notices_are_not_delivered_in_a_heap() {
        let (_root, inbox) = inbox();
        inbox.put(&notice(Audience::Readers, "古い")).unwrap();
        let late = now_ms() + KEEP_MS + 60_000;
        let later = inbox.list_at(Some("phone"), Some(0), late).unwrap();
        assert!(later.items.is_empty());
        assert_eq!(later.cursor, 1);
        for index in 0..LISTED {
            let next = notice(Audience::Readers, &index.to_string());
            inbox.put(&next).unwrap();
        }
        let all = inbox.list(Some("phone"), Some(0)).unwrap();
        assert_eq!(all.items.len(), LISTED);
        assert_eq!(all.items[0].text, "0");
        assert_eq!(all.cursor, LISTED as i64 + 1);
        // 期限で消しても番号は戻らない。
        let expired = "UPDATE app_notices SET at = 0";
        let conn = inbox.store.connection().unwrap();
        conn.execute(expired, []).unwrap();
        drop(conn);
        inbox.put(&notice(Audience::Readers, "次")).unwrap();
        let next = inbox.list(Some("phone"), Some(0)).unwrap();
        assert_eq!(next.items.len(), 1);
        assert_eq!(next.cursor, LISTED as i64 + 2);
    }
}
