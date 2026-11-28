//! 更新確認が見つけた、作品の属性ではない事実：まだ取り込んでいない改稿と、一部保存の補完。
//!
//! 補完の回数は、取得元によらない補完の記録（`repair_attempts`）に書く。同じ版・同じ欠けでは
//! 上限まで。版が進めば、前の版の記録は保存と一緒に消える。

use super::{repair_attempts, Error, Fingerprint, Library, LibraryId, Result};
use rusqlite::{params, Connection, OptionalExtension};

#[cfg(test)]
#[path = "save_repairs_tests.rs"]
mod tests;

/// 補完で取り直す pixiv 作品の上限（一度に返す件数）。
pub const MAX_INCOMPLETE_SAVE_REPAIRS: usize = 500;

impl Library {
    /// 改稿の候補がまだ判断されていない棚の作品と、更新確認がそれを見つけた時刻（ミリ秒）。
    /// 棚から外した作品は含めない。
    pub fn pending_revisions(&self) -> Result<Vec<(LibraryId, i64)>> {
        let conn = self.reader()?;
        let mut statement = conn.prepare(
            "SELECT c.work_id,c.updated_at FROM discovery_candidates c
               JOIN work_current_projection p ON p.work_id=c.work_id
              WHERE c.kind='revision' AND c.decision='pending'
              ORDER BY c.work_id",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, i64>(1)?))
        })?;
        rows.map(|row| {
            let (work, found) = row?;
            let work = LibraryId::from_slice(&work)
                .map_err(|_| Error::Integrity("候補の作品 ID が不正です".into()))?;
            Ok((work, found))
        })
        .collect()
    }

    /// 改稿の候補がまだ判断されていない棚の作品か。
    pub fn has_pending_revision(&self, work: LibraryId) -> Result<bool> {
        let conn = self.reader()?;
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM discovery_candidates c
               JOIN work_current_projection p ON p.work_id=c.work_id
              WHERE c.work_id=?1 AND c.kind='revision' AND c.decision='pending')",
            [work.as_bytes().as_slice()],
            |row| row.get(0),
        )?)
    }

    /// 取得元から取り直せば補える見込みのある一部保存の pixiv 作品を `(作品 ID, 題名, 今の版)` で
    /// 返す。同じ版と欠けで補完の上限（`attempt_limit`、最初の保存を含む）に届いていないものだけ。
    /// 試した回数は、ここで返した版に数える。
    pub fn incomplete_save_repairs(
        &self,
        limit: usize,
        attempt_limit: u32,
    ) -> Result<Vec<(String, String, LibraryId)>> {
        if attempt_limit <= 1 {
            return Ok(Vec::new());
        }
        let limit = limit.clamp(1, MAX_INCOMPLETE_SAVE_REPAIRS);
        let conn = self.reader()?;
        let mut statement = conn.prepare(
            "SELECT p.external_key,p.title,p.snapshot_id,p.work_id,a.work_id IS NOT NULL
               FROM discovery_candidates c
               JOIN work_current_projection p ON p.work_id=c.work_id
               LEFT JOIN repair_attempts a ON a.work_id=p.work_id
              WHERE p.provider='pixiv' AND c.decision='held' AND c.hold_kind='incomplete'
              ORDER BY c.work_id",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get::<_, Vec<u8>>(2)?,
                row.get::<_, Vec<u8>>(3)?,
                row.get::<_, bool>(4)?,
            ))
        })?;
        let mut selected = Vec::new();
        for row in rows {
            let (key, title, snapshot, work, recorded) = row?;
            let snapshot = LibraryId::from_slice(&snapshot)
                .map_err(|_| Error::Integrity("保存版の ID が不正です".into()))?;
            let work = LibraryId::from_slice(&work)
                .map_err(|_| Error::Integrity("作品 ID が不正です".into()))?;
            // 初回の保存だけなら 1 回。記録がある作品だけ、今の欠けを読んで照合する。
            if recorded {
                let fingerprint = self.pixiv_gap_fingerprint(&conn, work, snapshot)?;
                if repair_attempts::attempts(&conn, work, snapshot, fingerprint)?.max(1)
                    >= attempt_limit
                {
                    continue;
                }
            }
            selected.push((key, title, snapshot));
            if selected.len() == limit {
                break;
            }
        }
        Ok(selected)
    }

    /// 保存ジョブが取得を始める版と欠けを確かめ、その実行項目の印と同じ取引で回数を数える。
    /// 同じ欠けでの項目の再開は、既に数えた試行の続きとして扱う。
    pub(crate) fn begin_pixiv_repair_attempt(
        &self,
        conn: &Connection,
        key: &str,
        snapshot: LibraryId,
        started_gap: Option<Fingerprint>,
        attempt_limit: u32,
        at: i64,
    ) -> Result<Option<Fingerprint>> {
        let work = conn
            .query_row(
                "SELECT p.work_id FROM work_current_projection p
                   JOIN discovery_candidates c ON c.work_id=p.work_id
                  WHERE p.provider='pixiv' AND p.external_key=?1 AND p.snapshot_id=?2
                    AND c.decision='held' AND c.hold_kind='incomplete'",
                params![key, snapshot.as_bytes().as_slice()],
                |row| row.get::<_, Vec<u8>>(0),
            )
            .optional()?;
        let Some(work) = work else {
            return Ok(None);
        };
        let work = LibraryId::from_slice(&work)
            .map_err(|_| Error::Integrity("作品 ID が不正です".into()))?;
        let fingerprint = self.pixiv_gap_fingerprint(conn, work, snapshot)?;
        if started_gap != Some(fingerprint) {
            if repair_attempts::attempts(conn, work, snapshot, fingerprint)?.max(1) >= attempt_limit
            {
                return Ok(None);
            }
            repair_attempts::record_retry(conn, work, snapshot, fingerprint, at)?;
        }
        Ok(Some(fingerprint))
    }

    /// pixiv の版の欠け：表示できない挿絵の参照と、取得元で伏せられていた作品情報。
    fn pixiv_gap_fingerprint(
        &self,
        conn: &Connection,
        work: LibraryId,
        snapshot: LibraryId,
    ) -> Result<Fingerprint> {
        let mut gaps = match self.pixiv_source_image_gaps(work, snapshot) {
            Ok(gaps) => gaps,
            Err(Error::ResourceUnavailable) => Vec::new(),
            Err(error) => return Err(error),
        };
        let original = match self.work_original(work, snapshot) {
            Ok(original) => original,
            Err(Error::ResourceUnavailable) => None,
            Err(error) => return Err(error),
        };
        if let Some(original) = original {
            let value = serde_json::from_str::<serde_json::Value>(&original)?;
            gaps.extend(
                super::masked_pixiv_metadata(&value)
                    .into_iter()
                    .map(|field| format!("metadata:{field}")),
            );
        }
        repair_attempts::gap_fingerprint(conn, snapshot, &gaps)
    }
}
