//! 棚の部分写し。作者・シリーズのアーカイブとして、選んだ作品だけを自立した棚の形で写し、
//! あとで同じ棚へ取り込み直す。
//!
//! 行は識別子ごと写す。保存状態の指紋が作品・作者・タグ・ファイルの識別子を含むので、付け替えると
//! 検査を通らない。だから取り込めるのは同じ棚（同じ棚の写しを含む）から作った部分写しだけで、
//! 今の棚にある行は書き換えず、無い行だけを足す。同じ作品や作者が別の識別子で保存し直されて
//! いれば、その作品は足さずに数だけ伝える。
//!
//! 写しの作成も取り込みも同じ手順で行う。作成は空の棚へ、取り込みは今の棚へ足すだけの違い。
use super::{
    publish::{is_staged_copy, StagedCopy, PART_STAGE_PREFIX},
    repository::PreparedFile,
    ContentFile, Error, Fingerprint, Library, LibraryId, Result,
};
use piep_storage::StoredFile;
use rusqlite::{Connection, ErrorCode, OptionalExtension, ToSql, TransactionBehavior};
use std::collections::HashMap;
use std::path::Path;

/// 部分写しの形式の記録。棚の `library.json` とは名前を分け、棚として開けないようにする。
pub const PART_MARKER: &str = "library-part.json";

/// 作品ごとの写し・取り込みの結果。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartTransfer {
    /// 新しく足した作品。
    pub added: u64,
    /// 棚から外していた作品を、残っていた記録のまま棚へ戻した数。
    pub restored: u64,
    /// すでに棚にあって、そのままにした作品。
    pub already: u64,
    /// 同じ作品・作者・タグなどが別の記録として保存し直されていて、足せなかった作品。
    pub conflicts: u64,
}

/// 棚の写しで保存されたものを取り込んだ結果（作品・作者・シリーズの数）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureAdoption {
    /// この棚に無かったもの。
    pub added: u64,
    /// 新しい保存版を足して、今の版を進めたもの。
    pub updated: u64,
    /// この棚の版がすでに同じか、先へ進んでいるもの。
    pub already: u64,
    /// この棚で外していたので、戻さなかった作品。
    pub removed: u64,
    /// 両方で別の保存版を作っていたので、この棚の版を残したもの。
    pub conflicts: u64,
}

/// 一作品ぶんの範囲を置く一時表。写す側の行を選ぶのに使う。
const SCOPE: &str = "
CREATE TEMP TABLE IF NOT EXISTS px_e(id BLOB PRIMARY KEY);
CREATE TEMP TABLE IF NOT EXISTS px_h(id BLOB PRIMARY KEY);
CREATE TEMP TABLE IF NOT EXISTS px_s(id BLOB PRIMARY KEY);
CREATE TEMP TABLE IF NOT EXISTS px_ns(id BLOB PRIMARY KEY);
CREATE TEMP TABLE IF NOT EXISTS px_r(id BLOB PRIMARY KEY);
CREATE TEMP TABLE IF NOT EXISTS px_f(id BLOB PRIMARY KEY);
CREATE TEMP TABLE IF NOT EXISTS px_ne(id BLOB PRIMARY KEY);
CREATE TEMP TABLE IF NOT EXISTS px_nb(snapshot_id BLOB, recipe INTEGER, PRIMARY KEY(snapshot_id,recipe));
CREATE TEMP TABLE IF NOT EXISTS px_w(id BLOB PRIMARY KEY);
DELETE FROM px_w;";
const CLEAR: &str =
    "DELETE FROM px_e; DELETE FROM px_h; DELETE FROM px_s; DELETE FROM px_ns; DELETE FROM px_r;
DELETE FROM px_f; DELETE FROM px_ne; DELETE FROM px_nb;";
const DROP_SCOPE: &str = "DROP TABLE IF EXISTS temp.px_e; DROP TABLE IF EXISTS temp.px_h; DROP TABLE IF EXISTS temp.px_s;
DROP TABLE IF EXISTS temp.px_ns; DROP TABLE IF EXISTS temp.px_r; DROP TABLE IF EXISTS temp.px_f;
DROP TABLE IF EXISTS temp.px_ne; DROP TABLE IF EXISTS temp.px_nb; DROP TABLE IF EXISTS temp.px_w;";

/// 作品から、その保存状態が指す作者・シリーズへ広げる（作者の紹介の保存状態が指す先も）。
const CLOSURE: &str = "INSERT OR IGNORE INTO px_e
SELECT p.person_id FROM src.snapshot_people p JOIN src.revision_snapshots s ON s.id=p.snapshot_id
 WHERE s.entity_id IN px_e AND s.published=1
UNION SELECT q.series_id FROM src.snapshot_series q JOIN src.revision_snapshots s ON s.id=q.snapshot_id
 WHERE s.entity_id IN px_e AND s.published=1";
/// 写す取得の記録。結果が未確定の保存状態を指すものは写さない。
const OBSERVATIONS: &str =
    "entity_id IN px_h AND (result_snapshot_id IS NULL OR result_snapshot_id IN px_s)";
const EDITS: &str = "work_id IN px_e AND sealed=1";

/// 写す範囲の行が指すファイル。
fn files_sql() -> String {
    format!(
        "INSERT OR IGNORE INTO px_f
 SELECT raw_file_id FROM src.acquisition_observations WHERE {OBSERVATIONS} AND raw_file_id IS NOT NULL
 UNION SELECT body_file_id FROM src.acquisition_observations WHERE {OBSERVATIONS} AND body_file_id IS NOT NULL
 UNION SELECT request_hash FROM src.acquisition_observations WHERE {OBSERVATIONS}
 UNION SELECT body_file_id FROM src.revision_snapshots WHERE id IN px_s AND body_file_id IS NOT NULL
 UNION SELECT file_id FROM src.snapshot_files WHERE snapshot_id IN px_s
 UNION SELECT file_id FROM src.media_renditions WHERE id IN px_r AND file_id IS NOT NULL
 UNION SELECT content_file_id FROM src.edit_revisions WHERE {EDITS}
 UNION SELECT file_id FROM src.edit_media WHERE edit_id IN (SELECT id FROM src.edit_revisions WHERE {EDITS})
 UNION SELECT body_file_id FROM src.reader_binding_sets WHERE snapshot_id IN px_s"
    )
}

/// 表ごとの列と主キー。写す先の表の形に合わせる（写す元も同じ版へ移行済み）。
struct Tables(HashMap<&'static str, (Vec<String>, Vec<String>)>);

const TABLES: &[&str] = &[
    "entities",
    "external_identities",
    "works",
    "people",
    "series",
    "source_revisions",
    "revision_snapshots",
    "acquisition_observations",
    "tags",
    "source_media",
    "media_renditions",
    "media_observations",
    "snapshot_observations",
    "snapshot_files",
    "snapshot_media",
    "snapshot_people",
    "snapshot_series",
    "snapshot_tags",
    "reader_binding_sets",
    "reader_bindings",
    "entity_current",
    "source_entity_state",
    "edit_revisions",
    "edit_media",
    "edit_blocks",
    "edit_documents",
    "edit_archive",
    "work_user_state",
    "reading_positions",
    "user_tags",
    "work_user_tag_state",
    "work_user_tags",
    "body_text_stats",
    "attachment_recognitions",
    "ai_notes",
    "library_items",
    "work_links",
    "link_evidence",
];

impl Tables {
    fn read(conn: &Connection) -> Result<Self> {
        let mut tables = HashMap::new();
        for &table in TABLES {
            let mut stmt = conn.prepare(&format!("PRAGMA main.table_info({table})"))?;
            let mut columns = Vec::new();
            let mut keys = Vec::new();
            for row in stmt.query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, i64>(5)?)))? {
                let (name, key) = row?;
                if key > 0 {
                    keys.push((key, name.clone()));
                }
                columns.push(name);
            }
            keys.sort();
            if columns.is_empty() || keys.is_empty() {
                return Err(Error::Integrity(format!("{table} の形を読めません")));
            }
            tables.insert(table, (columns, keys.into_iter().map(|(_, k)| k).collect()));
        }
        Ok(Self(tables))
    }

    /// 写す元の `filter` に合う行のうち、写す先に主キーの無い行を足す。`overrides` は列の値を
    /// 置き換える式（封をする前の形で入れるのに使う）。足した行の数を返す。
    fn copy(
        &self,
        conn: &Connection,
        table: &str,
        filter: &str,
        overrides: &[(&str, &str)],
        values: &[&dyn ToSql],
    ) -> Result<usize> {
        let (columns, keys) = self
            .0
            .get(table)
            .ok_or_else(|| Error::Integrity(format!("{table} は写す表にありません")))?;
        let selected = columns
            .iter()
            .map(|c| {
                overrides
                    .iter()
                    .find(|(name, _)| name == c)
                    .map_or_else(|| format!("x.\"{c}\""), |(_, value)| (*value).to_owned())
            })
            .collect::<Vec<_>>()
            .join(",");
        let names = columns
            .iter()
            .map(|c| format!("\"{c}\""))
            .collect::<Vec<_>>()
            .join(",");
        let same = keys
            .iter()
            .map(|k| format!("y.\"{k}\" IS x.\"{k}\""))
            .collect::<Vec<_>>()
            .join(" AND ");
        let sql = format!(
            "INSERT INTO main.\"{table}\"({names}) SELECT {selected} FROM src.\"{table}\" AS x
             WHERE ({filter}) AND NOT EXISTS(SELECT 1 FROM main.\"{table}\" AS y WHERE {same})"
        );
        Ok(conn.prepare_cached(&sql)?.execute(values)?)
    }
}

/// 実体の写し方。
#[derive(Clone, Copy, PartialEq, Eq)]
enum Copying {
    /// 利用者が持ち出すアーカイブと、その取り込み。元が壊れても影響を受けない別のファイルにする。
    Independent,
    /// 棚の写しどうしの受け渡し。実体は不変なので、棚を組むときと同じくハードリンクで共有する。
    /// 展開と圧縮をやり直さないぶん速い。
    Shared,
}

/// `file` の実体を `from` から `into` へ写し、中身を確かめて返す。
fn bring(
    from: &Library,
    into: &Library,
    file: &ContentFile,
    copying: Copying,
) -> Result<StoredFile> {
    if copying == Copying::Shared {
        into.objects.adopt_chunks(&from.objects, &file.chunks)?;
        if let Ok(stored) = into.objects.inspect(file) {
            return Ok(stored);
        }
    }
    from.objects.replicate(file, &into.objects)?;
    Ok(into.objects.inspect(file)?)
}

/// 別の識別子で保存し直された行とぶつかった（足せない）か。それ以外の失敗は全体を止める。
fn conflicted(error: &Error) -> bool {
    matches!(error, Error::Sql(rusqlite::Error::SqliteFailure(e, _)) if e.code == ErrorCode::ConstraintViolation)
}

fn exists(conn: &Connection, sql: &str, id: &[u8]) -> Result<bool> {
    Ok(conn.query_row(sql, [id], |_| Ok(())).optional()?.is_some())
}

impl Library {
    /// 部分写しか（形式の記録で見分ける）。
    pub fn is_part(root: &Path) -> bool {
        root.join(PART_MARKER).is_file()
            && root.canonicalize().is_ok_and(|root| !is_staged_copy(&root))
    }

    /// 選んだ作品を、その作者・シリーズ・版・編集・読書位置・画像・添付ごと、まだ無いフォルダー
    /// `destination` へ自立した部分写しとして写す。写し終えて全体を検査するまでは置かない。
    pub fn copy_works(&self, works: &[LibraryId], destination: &Path) -> Result<PartTransfer> {
        let stage = StagedCopy::new(destination, PART_STAGE_PREFIX)?;
        // 写す途中で、写し元の台帳が参照しなくなった実体を回収されないようにする。
        let _turn = self.storage_gate.lock().map_err(|_| Error::Busy)?;
        let outcome = {
            let part = Library::create_staged_copy(&stage.path(), self.id)?;
            let outcome = {
                let mut conn = part.conn.lock().map_err(|_| Error::Busy)?;
                attached(self, &mut conn, |conn| {
                    transfer_attached(self, &part, conn, works)
                })?
            };
            if outcome.conflicts != 0 || outcome.restored != 0 {
                return Err(Error::Integrity(
                    "写しの作品が一部しか写せませんでした".into(),
                ));
            }
            part.verify()?;
            part.conn
                .lock()
                .map_err(|_| Error::Busy)?
                .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
            outcome
        };
        stage.publish(self.id, PART_MARKER)?;
        Ok(outcome)
    }

    /// 部分写しの作品を、この棚へ足す。今の棚にある行は書き換えない。
    pub fn merge_part(&self, part: &Library) -> Result<PartTransfer> {
        if part.id != self.id {
            return Err(Error::Unsupported(
                "別のライブラリから作った写しは取り込めません".into(),
            ));
        }
        let _turn = self.storage_gate.lock().map_err(|_| Error::Busy)?;
        self.bring_missing(part, Copying::Independent)?;
        let works = part
            .reader()?
            .prepare("SELECT work_id FROM library_items ORDER BY added_at,work_id")?
            .query_map([], |r| r.get::<_, Vec<u8>>(0))?
            .map(|id| {
                LibraryId::from_slice(&id?)
                    .map_err(|_| Error::Integrity("作品 ID が不正です".into()))
            })
            .collect::<Result<Vec<_>>>()?;
        let mut conn = self.conn.lock().map_err(|_| Error::Busy)?;
        attached(part, &mut conn, |conn| {
            transfer_attached(part, self, conn, &works)
        })
    }

    /// 部分写しのファイルのうち、この棚に無いものの実体を写す。台帳の書き込みを長く止めないよう、
    /// 行を足す前に済ませる。
    fn bring_missing(&self, part: &Library, copying: Copying) -> Result<()> {
        let files = {
            let theirs = part.reader()?;
            let ours = self.reader()?;
            let ids = theirs
                .prepare("SELECT id FROM content_files WHERE sealed=1 ORDER BY id")?
                .query_map([], |r| r.get::<_, Vec<u8>>(0))?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            let mut missing = Vec::new();
            for id in ids {
                if !exists(&ours, "SELECT 1 FROM content_files WHERE id=?1", &id)? {
                    missing.push(Self::file_from_conn(&theirs, fingerprint(id)?)?);
                }
            }
            missing
        };
        for file in &files {
            bring(part, self, file, copying)?;
        }
        Ok(())
    }

    /// 番号 `after` より後の保存を `limit` 件まで数えたときの、最後の番号。無ければ `None`。
    pub fn captures_until(&self, after: i64, limit: usize) -> Result<Option<i64>> {
        Ok(self.reader()?.query_row(
            "SELECT max(sequence) FROM (SELECT sequence FROM outbox
               WHERE operation='capture' AND sequence>?1 ORDER BY sequence LIMIT ?2)",
            rusqlite::params![after, i64::try_from(limit).unwrap_or(i64::MAX)],
            |r| r.get(0),
        )?)
    }

    /// 変更の記録の番号が `after` より後で `until` までの保存を、まだ無いフォルダー `destination` へ
    /// 自立した部分写しとして写す。受け手は `adopt_received` で取り込む。
    pub fn copy_captures(&self, after: i64, until: i64, destination: &Path) -> Result<()> {
        let stage = StagedCopy::new(destination, PART_STAGE_PREFIX)?;
        let _turn = self.storage_gate.lock().map_err(|_| Error::Busy)?;
        {
            let part = Library::create_staged_copy(&stage.path(), self.id)?;
            let outcome = {
                let mut conn = part.conn.lock().map_err(|_| Error::Busy)?;
                attached(self, &mut conn, |conn| {
                    adopt_attached(self, &part, conn, after, until)
                })?
            };
            if outcome.conflicts != 0 {
                return Err(Error::Integrity(
                    "保存したものが一部しか写せませんでした".into(),
                ));
            }
            part.verify()?;
            part.conn
                .lock()
                .map_err(|_| Error::Busy)?
                .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        }
        stage.publish(self.id, PART_MARKER)
    }

    /// `copy_captures` の部分写しを取り込む。決まりは `adopt_captures` と同じ。
    pub fn adopt_received(&self, part: &Library) -> Result<CaptureAdoption> {
        self.check_same_shelf(part)?;
        let _turn = self.storage_gate.lock().map_err(|_| Error::Busy)?;
        self.bring_missing(part, Copying::Shared)?;
        self.adopt_range(part, 0)
    }

    fn check_same_shelf(&self, copy: &Library) -> Result<()> {
        if copy.id != self.id {
            return Err(Error::Unsupported(
                "別のライブラリで保存したものは取り込めません".into(),
            ));
        }
        Ok(())
    }

    /// 実体を片付ける処理と重ならないよう、呼び手が錠を持って呼ぶ。
    fn adopt_range(&self, copy: &Library, after: i64) -> Result<CaptureAdoption> {
        let mut conn = self.conn.lock().map_err(|_| Error::Busy)?;
        attached(copy, &mut conn, |conn| {
            adopt_attached(copy, self, conn, after, i64::MAX)
        })
    }

    /// 同じ棚の写し `copy` が、変更の記録の番号 `after` より後に保存した作品・作者・シリーズを、
    /// この棚へ取り込む。サーバーが保存したものをデスクトップ版へ渡すときと、サーバーが配る棚を
    /// 入れ替えるときに使う。
    ///
    /// 今の版を進めるのは、写しの履歴がこの棚の履歴の続きになっているときだけ。保存版の番号は
    /// 指紋に入っていて付け直せないので、両方で別の版を作っていればこの棚の版を残す。この棚で
    /// 外した作品は戻さない。お気に入りや読書位置など、利用者の状態は写さない。
    pub fn adopt_captures(&self, copy: &Library, after: i64) -> Result<CaptureAdoption> {
        self.check_same_shelf(copy)?;
        let _turn = self.storage_gate.lock().map_err(|_| Error::Busy)?;
        self.adopt_range(copy, after)
    }
}

fn fingerprint(id: Vec<u8>) -> Result<Fingerprint> {
    Ok(Fingerprint(id.try_into().map_err(|_| {
        Error::Integrity("ファイル ID が不正です".into())
    })?))
}

/// 書き込みの接続 `conn` に `from` の台帳を `src` としてつなぎ、一時表を用意して `run` を行う。
fn attached<T>(
    from: &Library,
    conn: &mut Connection,
    run: impl FnOnce(&mut Connection) -> Result<T>,
) -> Result<T> {
    let source = from.root().join("library.db");
    let source = source
        .to_str()
        .ok_or_else(|| Error::UnsafePath(source.clone()))?
        .to_owned();
    conn.execute("ATTACH DATABASE ?1 AS src", [source])?;
    let result = conn
        .execute_batch(SCOPE)
        .map_err(Error::from)
        .and_then(|()| run(conn));
    let dropped = conn.execute_batch(DROP_SCOPE);
    let detached = conn.execute_batch("DETACH DATABASE src");
    let outcome = result?;
    dropped?;
    detached?;
    Ok(outcome)
}

fn transfer_attached(
    from: &Library,
    into: &Library,
    conn: &mut Connection,
    works: &[LibraryId],
) -> Result<PartTransfer> {
    let tables = Tables::read(conn)?;
    let source = from.reader()?;
    let mut tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut outcome = PartTransfer::default();
    for &work in works {
        let w = work.as_bytes().as_slice();
        if exists(&tx, "SELECT 1 FROM main.library_items WHERE work_id=?1", w)? {
            outcome.already += 1;
            continue;
        }
        if !exists(&tx, "SELECT 1 FROM src.library_items WHERE work_id=?1", w)? {
            return Err(Error::Integrity(format!(
                "作品 {work} は写す元のライブラリにありません"
            )));
        }
        let known = exists(&tx, "SELECT 1 FROM main.entities WHERE id=?1", w)?;
        let copied = {
            let point = tx.savepoint()?;
            match copy_work(from, into, &source, &point, &tables, work) {
                Ok(()) => point.commit().map_err(Error::from),
                // 足せなかった作品は、書きかけの行ごと戻す（点を落とすと巻き戻る）。
                Err(error) => Err(error),
            }
        };
        match copied {
            Ok(()) if known => outcome.restored += 1,
            Ok(()) => outcome.added += 1,
            Err(error) if conflicted(&error) => {
                // 外していた作品の記録が残っていれば、残っている記録のまま棚へ戻す。
                let back = known
                    && exists(
                        &tx,
                        "SELECT 1 FROM main.entity_current WHERE entity_id=?1",
                        w,
                    )?
                    && {
                        let point = tx.savepoint()?;
                        let inserted =
                            tables.copy(&point, "library_items", "work_id=?1", &[], &[&w]);
                        match inserted {
                            Ok(n) => {
                                point.commit()?;
                                n == 1
                            }
                            Err(error) if conflicted(&error) => false,
                            Err(error) => return Err(error),
                        }
                    };
                if back {
                    outcome.restored += 1;
                } else {
                    outcome.conflicts += 1;
                    continue;
                }
            }
            Err(error) => return Err(error),
        }
        tx.execute("INSERT INTO px_w VALUES(?1)", [w])?;
    }
    // 作品どうしのつながりは、両端が棚にあるものだけ。
    tables.copy(
        &tx,
        "work_links",
        "(from_work_id IN px_w OR to_work_id IN px_w)
         AND from_work_id IN (SELECT id FROM main.works) AND to_work_id IN (SELECT id FROM main.works)
         AND NOT EXISTS(SELECT 1 FROM main.work_links z WHERE z.from_work_id=x.from_work_id
           AND z.to_work_id=x.to_work_id AND z.relation=x.relation)",
        &[],
        &[],
    )?;
    tables.copy(
        &tx,
        "link_evidence",
        "link_id IN (SELECT y.id FROM main.work_links y JOIN src.work_links z ON z.id=y.id)",
        &[],
        &[],
    )?;
    let changed = tx
        .prepare("SELECT id FROM px_w")?
        .query_map([], |r| r.get::<_, Vec<u8>>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for work in &changed {
        let work = LibraryId::from_slice(work)
            .map_err(|_| Error::Integrity("作品 ID が不正です".into()))?;
        into.refresh_work_list(&tx, work)?;
    }
    if !changed.is_empty() {
        tx.execute(
            "UPDATE library_meta SET generation=generation+1 WHERE singleton=1",
            [],
        )?;
    }
    tx.commit()?;
    Ok(outcome)
}

fn adopt_attached(
    from: &Library,
    into: &Library,
    conn: &mut Connection,
    after: i64,
    until: i64,
) -> Result<CaptureAdoption> {
    let tables = Tables::read(conn)?;
    let source = from.reader()?;
    let mut tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // 保存の記録は要求の識別子ごと写すので、一度取り込んだものは次から選ばれない。
    let captured = "operation='capture' AND sequence>?1 AND sequence<=?2
        AND NOT EXISTS(SELECT 1 FROM main.outbox o WHERE o.request_id=x.request_id)";
    let entities = tx
        .prepare(&format!(
            "SELECT entity_id FROM src.outbox x WHERE {captured} GROUP BY entity_id ORDER BY max(sequence)"
        ))?
        .query_map([after, until], |r| r.get::<_, Vec<u8>>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    // 番号はこの棚で振り直す。写しの番号は、この棚の別の記録と重なる。
    let record = |tx: &Connection, entity: &[u8]| {
        tx.execute(
            &format!(
                "INSERT INTO main.outbox(request_id,entity_id,operation,payload_json,created_at)
                 SELECT request_id,entity_id,operation,payload_json,created_at FROM src.outbox x
                 WHERE entity_id=?3 AND {captured} ORDER BY sequence"
            ),
            rusqlite::params![after, until, entity],
        )
    };
    let mut outcome = CaptureAdoption::default();
    let mut changed = false;
    for id in entities {
        let entity = LibraryId::from_slice(&id)
            .map_err(|_| Error::Integrity("保存した対象の ID が不正です".into()))?;
        let e = id.as_slice();
        let work = exists(&tx, "SELECT 1 FROM src.works WHERE id=?1", e)?;
        if work && !exists(&tx, "SELECT 1 FROM src.library_items WHERE work_id=?1", e)? {
            // 写しでも、保存したあとに外している。
            outcome.removed += 1;
            continue;
        }
        let saved_here = exists(
            &tx,
            "SELECT 1 FROM main.entity_current WHERE entity_id=?1",
            e,
        )?;
        if saved_here {
            if work && !exists(&tx, "SELECT 1 FROM main.library_items WHERE work_id=?1", e)? {
                outcome.removed += 1;
                continue;
            }
            let (current_is_known, only_here): (bool, bool) = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM main.revision_snapshots WHERE id=
                     (SELECT snapshot_id FROM src.entity_current WHERE entity_id=?1)),
                   EXISTS(SELECT 1 FROM main.revision_snapshots WHERE entity_id=?1
                     AND id NOT IN (SELECT id FROM src.revision_snapshots WHERE entity_id=?1))",
                [e],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            if current_is_known {
                // 作品と一緒に先に写した作者・シリーズも、保存の記録は残す。残さないと、部分写しの
                // 受け手がその保存を知らないままになる。
                record(&tx, e)?;
                outcome.already += 1;
                continue;
            }
            if only_here {
                outcome.conflicts += 1;
                continue;
            }
        }
        let copied = {
            let point = tx.savepoint()?;
            match adopt_entity(from, into, &source, &point, &tables, entity, work) {
                Ok(()) => point.commit().map_err(Error::from),
                Err(error) => Err(error),
            }
        };
        match copied {
            Ok(()) => {
                changed = true;
                record(&tx, e)?;
                if saved_here {
                    outcome.updated += 1;
                } else {
                    outcome.added += 1;
                }
            }
            Err(error) if conflicted(&error) => {
                log::warn!("ほかの写しで保存したものを取り込めません（{entity}）: {error}");
                outcome.conflicts += 1;
            }
            Err(error) => return Err(error),
        }
    }
    if changed {
        tx.execute(
            "UPDATE library_meta SET generation=generation+1 WHERE singleton=1",
            [],
        )?;
    }
    tx.commit()?;
    Ok(outcome)
}

/// 写しで保存した一つの対象の履歴を足し、今の版を写しの今の版へ進める。
fn adopt_entity(
    from: &Library,
    into: &Library,
    source: &Connection,
    conn: &Connection,
    tables: &Tables,
    entity: LibraryId,
    work: bool,
) -> Result<()> {
    let e = entity.as_bytes().as_slice();
    copy_history(from, into, source, conn, tables, entity, Copying::Shared)?;
    conn.execute(
        "UPDATE main.entity_current SET generation=generation+1,
           snapshot_id=(SELECT snapshot_id FROM src.entity_current WHERE entity_id=?1)
         WHERE entity_id=?1
           AND snapshot_id<>(SELECT snapshot_id FROM src.entity_current WHERE entity_id=?1)",
        [e],
    )?;
    // 時刻は新しいほうを残す（max は片方が NULL だと NULL になる）。
    conn.execute(
        "UPDATE main.source_entity_state SET
           last_checked_at=max(coalesce(last_checked_at,s.checked),coalesce(s.checked,last_checked_at)),
           last_fetched_at=max(coalesce(last_fetched_at,s.fetched),coalesce(s.fetched,last_fetched_at)),
           last_deep_checked_at=max(coalesce(last_deep_checked_at,s.deep),coalesce(s.deep,last_deep_checked_at)),
           source_updated_at=max(coalesce(source_updated_at,s.updated),coalesce(s.updated,source_updated_at))
         FROM (SELECT last_checked_at AS checked,last_fetched_at AS fetched,
                 last_deep_checked_at AS deep,source_updated_at AS updated
               FROM src.source_entity_state WHERE entity_id=?1) AS s
         WHERE entity_id=?1",
        [e],
    )?;
    if !work {
        return Ok(());
    }
    conn.execute(
        "UPDATE main.works SET content_type=(SELECT content_type FROM src.works WHERE id=?1) WHERE id=?1",
        [e],
    )?;
    tables.copy(conn, "library_items", "work_id=?1", &[], &[&e])?;
    // 保存したので、保存待ちの候補と前の版の補完の記録は要らない。
    conn.execute(
        "DELETE FROM main.discovery_candidates WHERE work_id=?1 AND decision<>'dismissed'",
        [e],
    )?;
    conn.execute(
        "DELETE FROM main.repair_attempts WHERE work_id=?1
           AND snapshot_id<>(SELECT snapshot_id FROM main.entity_current WHERE entity_id=?1)",
        [e],
    )?;
    into.refresh_work_list(conn, entity)
}

/// 一作品と、その利用者の状態を足す。
fn copy_work(
    from: &Library,
    into: &Library,
    source: &Connection,
    conn: &Connection,
    tables: &Tables,
    work: LibraryId,
) -> Result<()> {
    copy_history(from, into, source, conn, tables, work, Copying::Independent)?;
    copy_user_state(conn, tables, work)
}

/// 対象と、それが指す作者・シリーズの保存の履歴を、封をする前の形で入れてから封をする。
/// 指す先にこの棚の履歴があれば、それには手を付けない（両側で別々に取り直した作者の紹介が
/// ぶつかって、作品まで足せなくなるのを防ぐ）。
fn copy_history(
    from: &Library,
    into: &Library,
    source: &Connection,
    conn: &Connection,
    tables: &Tables,
    entity: LibraryId,
    copying: Copying,
) -> Result<()> {
    let e = entity.as_bytes().as_slice();
    conn.execute_batch(CLEAR)?;
    conn.execute("INSERT INTO px_e VALUES(?1)", [e])?;
    while conn.execute(CLOSURE, [])? > 0 {}
    conn.execute(
        "INSERT INTO px_h SELECT id FROM px_e
          WHERE id=?1 OR id NOT IN (SELECT entity_id FROM main.entity_current)",
        [e],
    )?;
    conn.execute_batch(
        "INSERT INTO px_s SELECT id FROM src.revision_snapshots WHERE entity_id IN px_h AND published=1;
         INSERT INTO px_ns SELECT id FROM px_s WHERE id NOT IN (SELECT id FROM main.revision_snapshots);
         INSERT OR IGNORE INTO px_r SELECT rendition_id FROM src.snapshot_media
          WHERE snapshot_id IN px_ns AND rendition_id IS NOT NULL;",
    )?;
    conn.execute(&files_sql(), [])?;

    // ファイルは実体を確かめてから台帳へ載せる。無ければ写す元から写す。
    let missing = conn
        .prepare("SELECT id FROM px_f WHERE id NOT IN (SELECT id FROM main.content_files)")?
        .query_map([], |r| r.get::<_, Vec<u8>>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for id in missing {
        let file = Library::file_from_conn(source, fingerprint(id)?)?;
        let stored = match into.objects.inspect(&file) {
            Ok(stored) => stored,
            Err(_) => bring(from, into, &file, copying)?,
        };
        Library::register_file(conn, &PreparedFile::from(stored))?;
    }

    let copy = |table: &str, filter: &str| tables.copy(conn, table, filter, &[], &[]);
    copy("entities", "id IN px_e")?;
    copy("external_identities", "entity_id IN px_e")?;
    for table in ["works", "people", "series"] {
        copy(table, "id IN px_e")?;
    }
    copy("source_revisions", "entity_id IN px_h")?;
    tables.copy(
        conn,
        "revision_snapshots",
        "id IN px_ns",
        &[("published", "0")],
        &[],
    )?;
    copy("acquisition_observations", OBSERVATIONS)?;
    copy(
        "tags",
        "id IN (SELECT tag_id FROM src.snapshot_tags WHERE snapshot_id IN px_ns)",
    )?;
    copy(
        "source_media",
        "id IN (SELECT media_id FROM src.snapshot_media WHERE snapshot_id IN px_ns)",
    )?;
    copy("media_renditions", "id IN px_r")?;
    copy("media_observations", "rendition_id IN px_r")?;
    for table in [
        "snapshot_observations",
        "snapshot_files",
        "snapshot_media",
        "snapshot_people",
        "snapshot_series",
        "snapshot_tags",
    ] {
        copy(table, "snapshot_id IN px_ns")?;
    }
    conn.execute(
        "UPDATE main.revision_snapshots SET published=1 WHERE id IN px_ns",
        [],
    )?;

    // 本文の参照の対応は、公開した保存状態に封をする前の形で入れる。
    conn.execute(
        "INSERT INTO px_nb SELECT snapshot_id,recipe FROM src.reader_binding_sets x WHERE snapshot_id IN px_s
          AND NOT EXISTS(SELECT 1 FROM main.reader_binding_sets y WHERE y.snapshot_id=x.snapshot_id AND y.recipe=x.recipe)",
        [],
    )?;
    let bound = "(snapshot_id,recipe) IN (SELECT snapshot_id,recipe FROM px_nb)";
    tables.copy(conn, "reader_binding_sets", bound, &[("sealed", "0")], &[])?;
    copy("reader_bindings", bound)?;
    conn.execute(
        &format!("UPDATE main.reader_binding_sets SET sealed=1 WHERE {bound}
          AND (snapshot_id,recipe) IN (SELECT snapshot_id,recipe FROM src.reader_binding_sets WHERE sealed=1)"),
        [],
    )?;
    copy("entity_current", "entity_id IN px_e")?;
    copy("source_entity_state", "entity_id IN px_e")?;
    copy("body_text_stats", "file_id IN px_f")?;
    copy("attachment_recognitions", "file_id IN px_f")?;
    Ok(())
}

/// 作品の編集・お気に入り・読書位置・自分のタグ・覚え書きを足し、棚に載せる。`copy_history` のあとに呼ぶ。
fn copy_user_state(conn: &Connection, tables: &Tables, work: LibraryId) -> Result<()> {
    let w = work.as_bytes().as_slice();
    let copy = |table: &str, filter: &str| tables.copy(conn, table, filter, &[], &[]);
    // 編集は親から順に。子は封をした親しか指せない。
    loop {
        conn.execute("DELETE FROM px_ne", [])?;
        let ready = conn.execute(
            &format!("INSERT INTO px_ne SELECT id FROM src.edit_revisions x WHERE {EDITS}
              AND id NOT IN (SELECT id FROM main.edit_revisions)
              AND (parent_id IS NULL OR parent_id IN (SELECT id FROM main.edit_revisions WHERE sealed=1))"),
            [],
        )?;
        if ready == 0 {
            break;
        }
        tables.copy(
            conn,
            "edit_revisions",
            "id IN px_ne",
            &[("sealed", "0")],
            &[],
        )?;
        copy("edit_media", "edit_id IN px_ne")?;
        copy("edit_blocks", "edit_id IN px_ne")?;
        conn.execute(
            "UPDATE main.edit_revisions SET sealed=1 WHERE id IN px_ne",
            [],
        )?;
    }
    copy("edit_documents", "work_id IN px_e")?;
    copy("edit_archive", "work_id IN px_e")?;
    copy("work_user_state", "work_id IN px_e")?;
    copy("reading_positions", "work_id IN px_e")?;
    copy(
        "user_tags",
        "id IN (SELECT tag_id FROM src.work_user_tags WHERE work_id IN px_e)",
    )?;
    copy("work_user_tag_state", "work_id IN px_e")?;
    copy("work_user_tags", "work_id IN px_e")?;
    // 作品の覚え書き（あらすじなど）は作り直すと重いので一緒に持つ。鍵は作品 ID の文字列。
    let key = work.to_string();
    tables.copy(
        conn,
        "ai_notes",
        "subject_type='work' AND subject_key=?1",
        &[],
        &[&key],
    )?;
    tables.copy(conn, "library_items", "work_id=?1", &[], &[&w])?;
    Ok(())
}

#[cfg(test)]
#[path = "partial_tests.rs"]
mod tests;
