//! 携帯が頼んだ更新の監視とコレクションの変更の控え。
//!
//! 配信中の写しは送信のたびに入れ替わるので、保存の依頼と同じくサーバーの状態の DB に置く。
//! 入れ替えるときに新しい写しへ当て直し、デスクトップ版は `/api/admin/shelf/edits` から取り込む。
//! デスクトップ版が取り込んだ変更は、次に送られる写しの記録に載るので、そこで控えから消す。

use super::store::{db_error, now_ms, ServerStore};
use crate::library::{Error, Library, LibraryId};
use crate::library_phone_edits::{PhoneEdit, PhoneEditOutcome};
use rusqlite::{params, OptionalExtension};

pub(super) const EDIT_TABLES: &str = "
    CREATE TABLE IF NOT EXISTS phone_edits (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        library_id TEXT NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL,
        edit TEXT NOT NULL,
        at INTEGER NOT NULL
    );";

/// 相手が見つからないままの変更を残す長さ。
const KEEP_MS: i64 = 30 * 24 * 60 * 60 * 1_000;

/// 控えの一件。`request` は棚に書く要求 ID（`phone_request`）。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(super) struct KeptEdit {
    pub sequence: i64,
    pub request: LibraryId,
    pub edit: PhoneEdit,
}

impl ServerStore {
    /// 変更を控える。同じ要求で違う変更なら `false`。
    pub(super) fn keep_phone_edit(
        &self,
        library: LibraryId,
        device: &str,
        request: LibraryId,
        edit: &PhoneEdit,
    ) -> Result<bool, String> {
        let written = serde_json::to_string(edit).map_err(|error| error.to_string())?;
        let conn = self.connection()?;
        let earlier: Option<(String, String)> = conn
            .query_row(
                "SELECT library_id,edit FROM phone_edits WHERE request_id=?1",
                [request.to_string()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(db_error)?;
        if let Some((of, earlier)) = earlier {
            let earlier: PhoneEdit =
                serde_json::from_str(&earlier).map_err(|error| error.to_string())?;
            return Ok(of == library.to_string() && earlier.same_order(edit));
        }
        conn.execute(
            "INSERT INTO phone_edits(library_id,request_id,device_id,edit,at) VALUES(?1,?2,?3,?4,?5)",
            params![
                library.to_string(),
                request.to_string(),
                device,
                written,
                now_ms()
            ],
        )
        .map_err(db_error)?;
        Ok(true)
    }

    pub(super) fn drop_phone_edit(&self, request: LibraryId) -> Result<(), String> {
        self.connection()?
            .execute(
                "DELETE FROM phone_edits WHERE request_id=?1",
                [request.to_string()],
            )
            .map(drop)
            .map_err(db_error)
    }

    /// `after` より後に控えた変更を、頼まれた順に返す。
    pub(super) fn phone_edits(
        &self,
        library: LibraryId,
        after: i64,
        limit: usize,
    ) -> Result<Vec<KeptEdit>, String> {
        let conn = self.connection()?;
        let mut statement = conn
            .prepare(
                "SELECT sequence,request_id,edit FROM phone_edits
                 WHERE library_id=?1 AND sequence>?2 ORDER BY sequence LIMIT ?3",
            )
            .map_err(db_error)?;
        let rows = statement
            .query_map(
                params![
                    library.to_string(),
                    after,
                    i64::try_from(limit).unwrap_or(i64::MAX)
                ],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .map_err(db_error)?;
        rows.map(|row| {
            let (sequence, request, edit) = row.map_err(db_error)?;
            Ok(KeptEdit {
                sequence,
                request: LibraryId::parse_str(&request).map_err(|error| error.to_string())?,
                edit: serde_json::from_str(&edit).map_err(|error| error.to_string())?,
            })
        })
        .collect()
    }

    /// 送られた写し `new` へ、送り手がまだ取り込んでいない変更を当て直す。`received` は前の写しを
    /// 受け取ったときの記録の番号で、その後に送り手が自分で変えた監視は送り手の値を残す。
    ///
    /// 送り手が取り込んだものと、送り手の値を残したものは控えから消す。残しておくと、
    /// デスクトップ版が新しい写しの分として読み直し、後から変えた値を元へ戻してしまう。
    pub(super) fn carry_phone_edits(
        &self,
        new: &Library,
        received: Option<i64>,
    ) -> Result<usize, String> {
        self.connection()?
            .execute("DELETE FROM phone_edits WHERE at<?1", [now_ms() - KEEP_MS])
            .map_err(db_error)?;
        let failed = |error: Error| error.to_string();
        // 途中で止まった入れ替えのやり直しでは、自分で当てた変更も棚の記録にある。送り手が取り込んだ
        // ものは、受け取った記録の番号までに載っている。
        let shipped = new.received_sequence().map_err(failed)?.unwrap_or(i64::MAX);
        let mut carried = 0;
        for kept in self.phone_edits(new.id, 0, usize::MAX)? {
            if let Some(sequence) = new.request_sequence(kept.request).map_err(failed)? {
                if sequence <= shipped {
                    self.drop_phone_edit(kept.request)?;
                }
                continue;
            }
            match new.apply_phone_edit(kept.request, &kept.edit, received) {
                Ok(PhoneEditOutcome::Applied) => carried += 1,
                Ok(PhoneEditOutcome::Overruled) => self.drop_phone_edit(kept.request)?,
                Ok(PhoneEditOutcome::Known | PhoneEditOutcome::Missing) => {}
                Err(Error::Integrity(error)) => {
                    log::warn!("携帯の変更を新しいライブラリへ写せません: {error}");
                    self.drop_phone_edit(kept.request)?;
                }
                Err(error) => return Err(failed(error)),
            }
        }
        Ok(carried)
    }
}
