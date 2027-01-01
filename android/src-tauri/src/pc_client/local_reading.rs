//! 端末内の読書位置と「続きを読む」。
//!
//! 呼び出しが返った時点で SQLite に確定している。WebView の localStorage は書き込みが遅れ、
//! ホームへ戻ってすぐアプリを止めると最後の位置が消えるので使わない。
//!
//! 記録は棚・利用者・作品の UUID で見分け、位置は保存版と編集の UUID に結ぶ。

use super::device_db::{DeviceDb, records_error};
use super::shelf::ShelfScope;
use super::shelf_reading::ReadingKeys;
use super::*;
use rusqlite::OptionalExtension;
use std::collections::HashSet;
use uuid::Uuid;

const MAX_WORK_JSON: usize = 64 * 1024;
const MAX_POSITION_JSON: usize = 4 * 1024;
const MAX_SHELF: i64 = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadingScope {
    library_id: String,
    subject_id: String,
}

impl From<ShelfScope> for ReadingScope {
    fn from(scope: ShelfScope) -> Self {
        Self {
            library_id: scope.library_id().get().to_string(),
            subject_id: scope.subject_id().get().to_string(),
        }
    }
}

impl ReadingScope {
    pub(super) fn valid(&self) -> bool {
        valid_id(&self.library_id) && valid_id(&self.subject_id)
    }

    /// 棚と利用者。同期の世代をまたいで残す記録の見出し。
    pub(super) fn owner(&self) -> String {
        format!("{}/{}", self.library_id, self.subject_id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadingKey {
    scope: ReadingScope,
    work_id: String,
}

impl ReadingKey {
    fn valid(&self) -> bool {
        self.scope.valid() && valid_id(&self.work_id)
    }
}

/// 1 作品の、端末での読書の記録。位置は `snapshot_id`・`edit_id` の本文のもの。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalReading {
    key: ReadingKey,
    snapshot_id: String,
    edit_id: Option<String>,
    page: i64,
    /// 画面の形を含む位置。中身は画面側が決める。
    position: Option<serde_json::Value>,
    progress: f64,
    finished: bool,
    /// 「続きを読む」に並べるか。開いただけの作品は並べない。
    shelved: bool,
    read_at: i64,
    /// 棚に出すための作品情報。
    work: Option<serde_json::Value>,
}

fn valid_id(value: &str) -> bool {
    Uuid::parse_str(value).is_ok_and(|id| !id.is_nil() && id.to_string() == value)
}

fn validate(reading: &LocalReading) -> Result<(), ClientError> {
    let json_len = |value: &Option<serde_json::Value>| {
        value.as_ref().map_or(0, |value| value.to_string().len())
    };
    if !reading.key.valid()
        || !valid_id(&reading.snapshot_id)
        || reading.edit_id.as_deref().is_some_and(|id| !valid_id(id))
        || !(0..=1_000_000).contains(&reading.page)
        || !(0.0..=1.0).contains(&reading.progress)
        || reading.read_at < 0
        || reading
            .position
            .as_ref()
            .is_some_and(|value| !value.is_object())
        || json_len(&reading.position) > MAX_POSITION_JSON
        || reading
            .work
            .as_ref()
            .is_some_and(|value| !value.is_object())
        || json_len(&reading.work) > MAX_WORK_JSON
    {
        return Err(ClientError::remote());
    }
    Ok(())
}

fn row_to_reading(row: &rusqlite::Row<'_>) -> rusqlite::Result<LocalReading> {
    let json = |text: Option<String>| text.and_then(|text| serde_json::from_str(&text).ok());
    Ok(LocalReading {
        key: ReadingKey {
            scope: ReadingScope {
                library_id: row.get("library_id")?,
                subject_id: row.get("subject_id")?,
            },
            work_id: row.get("work_id")?,
        },
        snapshot_id: row.get("snapshot_id")?,
        edit_id: row.get("edit_id")?,
        page: row.get("page")?,
        position: json(row.get("position")?),
        progress: row.get("progress")?,
        finished: row.get("finished")?,
        shelved: row.get("shelved")?,
        read_at: row.get("read_at")?,
        work: json(row.get("work")?),
    })
}

fn get(
    tx: &rusqlite::Transaction<'_>,
    key: &ReadingKey,
) -> Result<Option<LocalReading>, ClientError> {
    tx.query_row(
        "SELECT * FROM readings WHERE library_id = ?1 AND subject_id = ?2 AND work_id = ?3",
        rusqlite::params![key.scope.library_id, key.scope.subject_id, key.work_id],
        row_to_reading,
    )
    .optional()
    .map_err(records_error)
}

fn put(tx: &rusqlite::Transaction<'_>, reading: &LocalReading) -> Result<(), ClientError> {
    let text = |value: &Option<serde_json::Value>| value.as_ref().map(serde_json::Value::to_string);
    tx.execute(
        "INSERT INTO readings(library_id, subject_id, work_id, snapshot_id, edit_id, page, position,
             progress, finished, shelved, read_at, work)
         VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT(library_id, subject_id, work_id) DO UPDATE SET snapshot_id=excluded.snapshot_id,
             edit_id=excluded.edit_id, page=excluded.page, position=excluded.position,
             progress=excluded.progress, finished=excluded.finished, shelved=excluded.shelved,
             read_at=excluded.read_at, work=excluded.work",
        rusqlite::params![
            reading.key.scope.library_id,
            reading.key.scope.subject_id,
            reading.key.work_id,
            reading.snapshot_id,
            reading.edit_id,
            reading.page,
            text(&reading.position),
            reading.progress,
            reading.finished,
            reading.shelved,
            reading.read_at,
            text(&reading.work),
        ],
    )
    .map_err(records_error)?;
    Ok(())
}

fn shelf_by_status(
    tx: &rusqlite::Transaction<'_>,
    scope: &ReadingScope,
    limit: i64,
    finished: bool,
) -> Result<Vec<LocalReading>, ClientError> {
    let mut query = tx
        .prepare(
            "SELECT * FROM readings
             WHERE library_id = ?1 AND subject_id = ?2 AND shelved = 1 AND finished = ?3
             ORDER BY read_at DESC LIMIT ?4",
        )
        .map_err(records_error)?;
    let rows = query
        .query_map(
            rusqlite::params![scope.library_id, scope.subject_id, finished, limit],
            row_to_reading,
        )
        .map_err(records_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(records_error)
}

fn synced_shelf_by_status(
    tx: &rusqlite::Transaction<'_>,
    scope: &ReadingScope,
    keys: &ReadingKeys,
    limit: i64,
    finished: bool,
) -> Result<Vec<LocalReading>, ClientError> {
    // 棚で確定した読了・消去を一覧に当てる。端末自身の位置と未送信の読書は端末側を使う。
    // 読了は同じ本文に限る。別の端末の位置の割合は、端末内の画面全体の割合に流用しない。
    let mut query = tx
        .prepare(
            "WITH position AS (
                SELECT local.*,
                    CASE WHEN pending.work IS NULL
                         AND json_extract(remote.data, '$.mine')=0
                         AND json_extract(remote.data, '$.updatedAt')>local.read_at
                         THEN remote.data END AS received
                FROM readings local
                LEFT JOIN shelf_positions remote ON remote.scope=?3 AND remote.work=local.work_id
                LEFT JOIN shelf_pending pending ON pending.scope=?4 AND pending.work=local.work_id
                WHERE local.library_id=?1 AND local.subject_id=?2 AND local.work IS NOT NULL
                  AND (local.shelved=1 OR json_extract(remote.data, '$.finished')=1)
             ), status AS (
                SELECT *,
                    CASE
                        WHEN received IS NULL THEN NULL
                        WHEN json_extract(received, '$.finished')=0
                             AND json_extract(received, '$.location') IS NULL THEN 0
                        WHEN json_extract(received, '$.finished')=1
                             AND json_extract(received, '$.location.viewKind')=
                                 CASE WHEN edit_id IS NULL THEN 'snapshot' ELSE 'edit' END
                             AND json_extract(received, '$.location.viewId')=coalesce(edit_id, snapshot_id)
                             THEN 1
                    END AS synced_finished
                FROM position
             )
             SELECT library_id, subject_id, work_id, snapshot_id, edit_id, page, position,
                 CASE WHEN synced_finished=1 THEN 1.0 ELSE progress END AS progress,
                 coalesce(synced_finished, finished) AS finished, 1 AS shelved,
                 CASE WHEN synced_finished=1 THEN json_extract(received, '$.updatedAt')
                     ELSE read_at END AS read_at, work
             FROM status
             WHERE coalesce(synced_finished, shelved)=1
                 AND coalesce(synced_finished, finished)=?5
             ORDER BY read_at DESC LIMIT ?6",
        )
        .map_err(records_error)?;
    let rows = query
        .query_map(
            rusqlite::params![
                scope.library_id,
                scope.subject_id,
                keys.epoch,
                keys.owner,
                finished,
                limit
            ],
            row_to_reading,
        )
        .map_err(records_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(records_error)
}

/// この作品の、端末での記録を返す。
#[tauri::command]
pub async fn reading_local_get(
    db: State<'_, Arc<DeviceDb>>,
    key: ReadingKey,
) -> Result<Option<LocalReading>, ClientError> {
    if !key.valid() {
        return Err(ClientError::remote());
    }
    db.transaction(|tx| get(tx, &key))
}

/// 記録を置き換える。返った時点で確定している。
#[tauri::command]
pub async fn reading_local_put(
    db: State<'_, Arc<DeviceDb>>,
    reading: LocalReading,
) -> Result<(), ClientError> {
    validate(&reading)?;
    db.transaction(|tx| put(tx, &reading))
}

/// 「続きを読む」。この棚と利用者の記録を、新しく読んだ順に返す。
#[tauri::command]
pub async fn reading_local_shelf(
    db: State<'_, Arc<DeviceDb>>,
    pc: State<'_, PcClientState>,
    scope: ReadingScope,
    limit: i64,
    finished: Option<bool>,
    synced_scope: Option<ShelfScope>,
) -> Result<Vec<LocalReading>, ClientError> {
    if !scope.valid() {
        return Err(ClientError::remote());
    }
    let finished = finished.unwrap_or(false);
    let limit = limit.clamp(1, MAX_SHELF);
    read_shelf(&pc, synced_scope, &scope, |synced| {
        db.transaction(|tx| status_rows(tx, &scope, synced, limit, finished))
    })
}

/// 一覧のカードに出す、どこまで読んだかの印。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingMark {
    work_id: String,
    snapshot_id: String,
    edit_id: Option<String>,
    /// 0 から 1。ほかの端末だけで読んだ作品は、作品の全体に対する割合が分からないので無い。
    progress: Option<f64>,
    finished: bool,
    read_at: i64,
}

/// 印は件数で切らない。切ると、古い読了の作品が読んでいないように見える。
#[tauri::command]
pub async fn reading_local_marks(
    db: State<'_, Arc<DeviceDb>>,
    pc: State<'_, PcClientState>,
    scope: ReadingScope,
    synced_scope: Option<ShelfScope>,
) -> Result<Vec<ReadingMark>, ClientError> {
    if !scope.valid() {
        return Err(ClientError::remote());
    }
    read_shelf(&pc, synced_scope, &scope, |synced| {
        db.transaction(|tx| marks(tx, &scope, synced))
    })
}

fn marks(
    tx: &rusqlite::Transaction<'_>,
    scope: &ReadingScope,
    synced: Option<ShelfScope>,
) -> Result<Vec<ReadingMark>, ClientError> {
    let mut rows = status_rows(tx, scope, synced, i64::MAX, false)?;
    rows.extend(status_rows(tx, scope, synced, i64::MAX, true)?);
    let mut marks: Vec<_> = rows
        .into_iter()
        .map(|row| ReadingMark {
            work_id: row.key.work_id,
            snapshot_id: row.snapshot_id,
            edit_id: row.edit_id,
            progress: Some(row.progress),
            finished: row.finished,
            read_at: row.read_at,
        })
        .collect();
    if let Some(current) = synced {
        let known: HashSet<String> = marks.iter().map(|mark| mark.work_id.clone()).collect();
        marks.extend(
            remote_marks(tx, scope, &ReadingKeys::new(current))?
                .into_iter()
                .filter(|mark| !known.contains(&mark.work_id)),
        );
    }
    Ok(marks)
}

/// この端末では読んでいない作品の、ほかの端末で読んだ印。読みかけの判定は棚の一覧の絞り込みと同じ。
fn remote_marks(
    tx: &rusqlite::Transaction<'_>,
    scope: &ReadingScope,
    keys: &ReadingKeys,
) -> Result<Vec<ReadingMark>, ClientError> {
    let mut query = tx
        .prepare(
            "SELECT remote.work, json_extract(remote.data, '$.location.viewKind'),
                 json_extract(remote.data, '$.location.viewId'),
                 json_extract(remote.data, '$.finished'),
                 coalesce(json_extract(remote.data, '$.updatedAt'), 0)
             FROM shelf_positions remote
             LEFT JOIN readings local ON local.library_id=?1 AND local.subject_id=?2
                 AND local.work_id=remote.work
             LEFT JOIN shelf_pending pending ON pending.scope=?4 AND pending.work=remote.work
             WHERE remote.scope=?3 AND pending.work IS NULL
                 AND (local.work_id IS NULL OR (local.shelved=0
                     AND json_extract(remote.data, '$.mine')=0
                     AND json_extract(remote.data, '$.updatedAt')>local.read_at))
                 AND (json_extract(remote.data, '$.finished')=1
                     OR (json_extract(remote.data, '$.location') IS NOT NULL
                         AND NOT (json_extract(remote.data, '$.location.page')=0
                             AND json_extract(remote.data, '$.location.ratioPpm')=0)))",
        )
        .map_err(records_error)?;
    let rows = query
        .query_map(
            rusqlite::params![scope.library_id, scope.subject_id, keys.epoch, keys.owner],
            |row| {
                let view: Option<String> = row.get(2)?;
                let edited = row.get::<_, Option<String>>(1)?.as_deref() == Some("edit");
                Ok(ReadingMark {
                    work_id: row.get(0)?,
                    edit_id: if edited { view.clone() } else { None },
                    snapshot_id: if edited { None } else { view }.unwrap_or_default(),
                    progress: None,
                    finished: row.get(3)?,
                    read_at: row.get(4)?,
                })
            },
        )
        .map_err(records_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(records_error)
}

fn status_rows(
    tx: &rusqlite::Transaction<'_>,
    scope: &ReadingScope,
    synced: Option<ShelfScope>,
    limit: i64,
    finished: bool,
) -> Result<Vec<LocalReading>, ClientError> {
    match synced {
        Some(current) => {
            synced_shelf_by_status(tx, scope, &ReadingKeys::new(current), limit, finished)
        }
        None => shelf_by_status(tx, scope, limit, finished),
    }
}

/// 同期の記録を当てるのは、いまつながっている棚と同じ棚のときだけ。
fn read_shelf<T>(
    pc: &PcClientState,
    synced: Option<ShelfScope>,
    scope: &ReadingScope,
    read: impl FnOnce(Option<ShelfScope>) -> Result<T, ClientError>,
) -> Result<T, ClientError> {
    match synced {
        Some(current) if ReadingScope::from(current) != *scope => Err(ClientError::remote()),
        Some(current) => pc.with_shelf_scope(current, || read(Some(current))),
        None => read(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pc_client::device_db::tests::TempDir;

    fn id(number: u128) -> String {
        Uuid::from_u128(number).to_string()
    }

    fn reading(work_id: u128, read_at: i64) -> LocalReading {
        LocalReading {
            key: ReadingKey {
                scope: ReadingScope {
                    library_id: id(10),
                    subject_id: id(11),
                },
                work_id: id(work_id),
            },
            snapshot_id: id(12),
            edit_id: None,
            page: 2,
            position: Some(serde_json::json!({ "page": 2, "top": 120, "ratio": 0.4 })),
            progress: 0.3,
            finished: false,
            shelved: true,
            read_at,
            work: Some(
                serde_json::json!({ "id": id(work_id), "source": "pixiv", "sourceId": "100", "title": "作品" }),
            ),
        }
    }

    #[test]
    fn local_reading_keeps_same_source_on_two_shelves() {
        let db = DeviceDb::in_memory();
        let first = reading(1, 10);
        let mut second = reading(1, 20);
        second.key.scope.library_id = id(20);
        second.snapshot_id = id(21);
        second.page = 5;
        let mut other_reader = reading(1, 30);
        other_reader.key.scope.subject_id = id(30);
        other_reader.page = 7;
        db.transaction(|tx| put(tx, &first)).unwrap();
        db.transaction(|tx| put(tx, &second)).unwrap();
        db.transaction(|tx| put(tx, &other_reader)).unwrap();
        for reading in [first, second, other_reader] {
            assert_eq!(
                db.transaction(|tx| get(tx, &reading.key)).unwrap().as_ref(),
                Some(&reading)
            );
            assert_eq!(
                db.transaction(|tx| shelf_by_status(tx, &reading.key.scope, 10, false))
                    .unwrap(),
                vec![reading]
            );
        }
    }

    #[test]
    fn a_saved_reading_reads_back_exactly() {
        let dir = TempDir::new("local-roundtrip");
        let db = DeviceDb::new(&dir.0);
        let mut saved = reading(1, 10);
        saved.edit_id = Some(id(13));
        db.transaction(|tx| put(tx, &saved)).unwrap();
        assert_eq!(
            db.transaction(|tx| get(tx, &saved.key)).unwrap(),
            Some(saved)
        );
        assert_eq!(
            db.transaction(|tx| get(tx, &reading(2, 0).key)).unwrap(),
            None
        );
    }

    #[test]
    fn the_shelf_keeps_unfinished_shelved_works_newest_first() {
        let dir = TempDir::new("local-shelf");
        let db = DeviceDb::new(&dir.0);
        let first = reading(1, 10);
        let scope = first.key.scope.clone();
        let mut finished = reading(3, 40);
        finished.finished = true;
        let mut opened_only = reading(4, 50);
        opened_only.shelved = false;
        for item in [first, finished, opened_only, reading(5, 20)] {
            db.transaction(|tx| put(tx, &item)).unwrap();
        }
        let shelf = db
            .transaction(|tx| shelf_by_status(tx, &scope, 10, false))
            .unwrap();
        let ids: Vec<_> = shelf.into_iter().map(|item| item.key.work_id).collect();
        assert_eq!(ids, [id(5), id(1)]);
        let finished = db
            .transaction(|tx| shelf_by_status(tx, &scope, 10, true))
            .unwrap();
        assert_eq!(finished.len(), 1);
        assert_eq!(finished[0].key.work_id, id(3));
    }

    #[test]
    fn marks_cover_every_read_work_beyond_the_shelf_limit() {
        let db = DeviceDb::in_memory();
        let scope = reading(1, 10).key.scope;
        let count = MAX_SHELF as u128 + 5;
        db.transaction(|tx| {
            for index in 1..=count {
                let mut item = reading(index, index as i64);
                item.finished = index > 1;
                put(tx, &item)?;
            }
            Ok(())
        })
        .unwrap();
        let rows = db.transaction(|tx| marks(tx, &scope, None)).unwrap();
        assert_eq!(rows.len() as u128, count);
        assert_eq!(rows.iter().filter(|row| !row.finished).count(), 1);
    }

    #[test]
    fn the_shelf_applies_remote_finishing_and_clearing_to_known_works() {
        let db = DeviceDb::in_memory();
        let scope = reading(1, 10).key.scope;
        let owner = format!("{}/{}", scope.library_id, scope.subject_id);
        let keys = ReadingKeys {
            epoch: format!("{owner}/{}", id(15)),
            owner,
        };
        let view = |view_id| serde_json::json!({ "viewKind": "snapshot", "viewId": view_id });
        db.transaction(|tx| {
            for (index, location, finished, mine, updated_at) in [
                (1, view(id(12)), true, false, 20),
                (2, serde_json::Value::Null, false, false, 20),
                (3, view(id(12)), true, false, 20),
                (4, view(id(13)), true, false, 20),
                (5, view(id(12)), true, true, 20),
                (6, view(id(12)), true, false, 9),
            ] {
                let local = reading(index, 10);
                put(tx, &local)?;
                let data = serde_json::json!({
                    "finished": finished, "mine": mine, "updatedAt": updated_at, "location": location,
                });
                tx.execute(
                    "INSERT INTO shelf_positions VALUES (?1, ?2, ?3)",
                    rusqlite::params![keys.epoch, local.key.work_id, data.to_string()],
                )
                .map_err(records_error)?;
            }
            tx.execute(
                "INSERT INTO shelf_pending VALUES (?1, ?2, '{}')",
                [&keys.owner, &id(3)],
            )
            .map_err(records_error)?;
            Ok(())
        })
        .unwrap();
        let finished = db
            .transaction(|tx| synced_shelf_by_status(tx, &scope, &keys, 10, true))
            .unwrap();
        assert_eq!(finished.len(), 1);
        assert_eq!(
            (&finished[0].key.work_id, finished[0].progress),
            (&id(1), 1.0)
        );
        let mut reading_ids: Vec<_> = db
            .transaction(|tx| synced_shelf_by_status(tx, &scope, &keys, 10, false))
            .unwrap()
            .into_iter()
            .map(|row| row.key.work_id)
            .collect();
        reading_ids.sort();
        assert_eq!(reading_ids, [id(3), id(4), id(5), id(6)]);
        for index in [1, 2] {
            let original = reading(index, 10);
            assert_eq!(
                db.transaction(|tx| get(tx, &original.key)).unwrap(),
                Some(original)
            );
        }
    }

    #[test]
    fn marks_include_works_read_only_on_other_devices() {
        let db = DeviceDb::in_memory();
        let scope = reading(1, 10).key.scope;
        let owner = format!("{}/{}", scope.library_id, scope.subject_id);
        let keys = ReadingKeys {
            epoch: format!("{owner}/{}", id(15)),
            owner,
        };
        let marks = db
            .transaction(|tx| {
                // 3 は端末で開いただけ、4 は端末のほうが新しい、5 は未送信がある。
                for (work, read_at) in [(3, 10), (4, 30)] {
                    let mut opened = reading(work, read_at);
                    opened.shelved = false;
                    opened.progress = 0.0;
                    put(tx, &opened)?;
                }
                for (work, page, ratio, finished) in [
                    (1, 0, 0, true),
                    (2, 0, 10, false),
                    (3, 2, 0, false),
                    (4, 2, 0, false),
                    (5, 2, 0, true),
                    (6, 0, 0, false),
                ] {
                    let data = serde_json::json!({
                        "finished": finished, "mine": false, "updatedAt": 20,
                        "location": { "viewKind": "snapshot", "viewId": id(12), "page": page, "ratioPpm": ratio },
                    });
                    tx.execute(
                        "INSERT INTO shelf_positions VALUES (?1, ?2, ?3)",
                        rusqlite::params![keys.epoch, id(work), data.to_string()],
                    )
                    .map_err(records_error)?;
                }
                tx.execute(
                    "INSERT INTO shelf_pending VALUES (?1, ?2, '{}')",
                    [&keys.owner, &id(5)],
                )
                .map_err(records_error)?;
                remote_marks(tx, &scope, &keys)
            })
            .unwrap();
        let mut found: Vec<_> = marks
            .iter()
            .map(|mark| (mark.work_id.clone(), mark.finished, mark.progress))
            .collect();
        found.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(
            found,
            [
                (id(1), true, None),
                (id(2), false, None),
                (id(3), false, None)
            ]
        );
    }

    #[test]
    fn a_record_is_rejected_when_it_is_too_large_or_malformed() {
        let mut large = reading(1, 1);
        large.work = Some(serde_json::json!({ "title": "x".repeat(MAX_WORK_JSON) }));
        assert!(validate(&large).is_err());
        let mut invalid = reading(1, 1);
        invalid.key.work_id = "42".into();
        assert!(validate(&invalid).is_err());
        let mut position = reading(1, 1);
        position.position = Some(serde_json::json!([1, 2]));
        assert!(validate(&position).is_err());
    }
}
