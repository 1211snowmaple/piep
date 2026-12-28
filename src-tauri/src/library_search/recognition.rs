//! 添付の PDF の、画像や図形になっている文字の読み取りと、その控え。
//!
//! 読み取りは一ページに 0.3〜0.5 秒かかる。作品を開くたびには走らせず、索引を合わせるときに
//! ファイルごとに一度だけ読んで控える。控えは派生の値で、棚と一緒に送られるので、読み取りの
//! 使えないサーバーや携帯でも同じ本文になる。

use crate::library::{Error, Fingerprint, Library, LibraryId, Result};
use crate::pdf::{self, RecognizedPages};
use rusqlite::{params, Connection, OptionalExtension};

impl Library {
    /// 控えてある読み取りの結果。無ければ空。
    pub(crate) fn recognized_pages(
        &self,
        conn: &Connection,
        file: Fingerprint,
    ) -> Result<RecognizedPages> {
        let json: Option<String> = conn
            .prepare_cached(
                "SELECT pages_json FROM attachment_recognitions WHERE file_id=?1 AND recipe=?2",
            )?
            .query_row(params![file.0.as_slice(), pdf::RECOGNITION_RECIPE], |r| {
                r.get(0)
            })
            .optional()?;
        Ok(match json {
            Some(json) => serde_json::from_str(&json)?,
            None => RecognizedPages::new(),
        })
    }

    /// 保存版の添付の PDF のうち、まだ読み取っていないものを読み取って控える。
    ///
    /// 読み取れるページがあるのに、この環境では読み取れないときに真を返す。
    pub(super) fn recognize_attachments(
        &self,
        snapshot: LibraryId,
        available: bool,
    ) -> Result<bool> {
        let files = {
            let conn = self.reader()?;
            let files: Vec<Vec<u8>> = conn
                .prepare_cached(
                    "SELECT DISTINCT file_id FROM snapshot_files
                     WHERE snapshot_id=?1 AND role='attachment' AND lower(original_name) LIKE '%.pdf'
                       AND file_id NOT IN (SELECT file_id FROM attachment_recognitions WHERE recipe=?2)",
                )?
                .query_map(
                    params![snapshot.as_bytes().as_slice(), pdf::RECOGNITION_RECIPE],
                    |r| r.get(0),
                )?
                .collect::<rusqlite::Result<_>>()?;
            files
                .into_iter()
                .map(|file| {
                    let id = Fingerprint(
                        file.try_into()
                            .map_err(|_| Error::Integrity("添付のハッシュが不正です".into()))?,
                    );
                    Self::file_from_conn(&conn, id)
                })
                .collect::<Result<Vec<_>>>()?
        };
        let mut waiting = false;
        for content in files {
            if content.length > pdf::MAX_PDF_BYTES {
                continue;
            }
            let mut bytes = Vec::with_capacity(content.length as usize);
            self.objects.export(&content, &mut bytes)?;
            if !available {
                waiting |= pdf::needs_recognition(&bytes).unwrap_or(false);
                continue;
            }
            let pages = match pdf::recognize(&bytes) {
                Ok(pages) => pages,
                Err(error) => {
                    // 壊れた PDF や鍵付きは、本文の取り出しも同じ理由で断り、読み手に伝える。
                    log::info!("添付の画像の文字を読み取れない: {error}");
                    continue;
                }
            };
            if pages.is_empty() {
                continue;
            }
            self.conn.lock().map_err(|_| Error::Busy)?.execute(
                "INSERT INTO attachment_recognitions(file_id,recipe,pages_json) VALUES(?1,?2,?3)
                 ON CONFLICT(file_id) DO UPDATE SET recipe=excluded.recipe,pages_json=excluded.pages_json",
                params![
                    content.id.0.as_slice(),
                    pdf::RECOGNITION_RECIPE,
                    serde_json::to_string(&pages)?
                ],
            )?;
        }
        Ok(waiting)
    }
}
