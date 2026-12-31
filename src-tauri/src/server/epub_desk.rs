//! 携帯から頼まれた EPUB の書き出し。サーバーが一冊ずつ作り、頼んだ端末が受け取りに来る。
//!
//! 棚は読むだけなので、作品の保存と違って端末ごとの許可は要らない。作った本は棚の外に置き、
//! 期限が過ぎたら消す。

use super::store::{db_error, now_ms, ServerStore};
use crate::commands::epub::{build_shelf_book, BookOptions, BuiltBook, ShelfBook};
use crate::library::{Library, LibraryId};
use piep_mobile_api::{MobileEpub, MobileEpubOrder};
use rusqlite::{params, OptionalExtension, Row};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

pub(super) const EPUB_TABLES: &str = "
    CREATE TABLE IF NOT EXISTS epub_books (
        request_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        library_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        title TEXT NOT NULL,
        template TEXT NOT NULL,
        writing_mode TEXT,
        shrink_images INTEGER NOT NULL,
        status TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0,
        missing INTEGER NOT NULL DEFAULT 0,
        skipped_images INTEGER NOT NULL DEFAULT 0,
        file_name TEXT,
        size INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );";

const DAY_MS: i64 = 24 * 60 * 60 * 1_000;
/// 作った本を置いておく長さ。
const KEEP_FILE_MS: i64 = 7 * DAY_MS;
/// 受け取れなくなった本と失敗を、一覧に残す長さ。
const KEEP_ROW_MS: i64 = 30 * DAY_MS;
/// 一台が置いておける本の数。
const MAX_BOOKS: i64 = 30;
/// 縮小するときの長い辺。デスクトップ版の初期値と同じ。
const SHRUNK_EDGE: u32 = 2000;

const COLUMNS: &str = "request_id, kind, target_id, title, template, writing_mode, shrink_images,
    status, done, total, missing, skipped_images, file_name, size, created_at, updated_at";

#[derive(Debug, PartialEq)]
pub(super) enum Ordered {
    Book(Box<MobileEpub>),
    /// 同じ依頼 ID で、別の本を頼んでいる。
    Reused,
    TooMany,
}

fn book(row: &Row) -> rusqlite::Result<MobileEpub> {
    let status: String = row.get(7)?;
    let updated_at: i64 = row.get(15)?;
    Ok(MobileEpub {
        request_id: row.get(0)?,
        kind: row.get(1)?,
        target_id: row.get(2)?,
        title: row.get(3)?,
        template: row.get(4)?,
        writing_mode: row.get(5)?,
        shrink_images: row.get(6)?,
        ready_until: (status == "ready").then_some(updated_at + KEEP_FILE_MS),
        status,
        done: row.get(8)?,
        total: row.get(9)?,
        missing: row.get(10)?,
        skipped_images: row.get(11)?,
        file_name: row.get(12)?,
        size: row.get(13)?,
        created_at: row.get(14)?,
    })
}

/// 配っている棚の、EPUB の窓口。
pub(super) struct EpubDesk {
    store: Arc<ServerStore>,
    library: Arc<Library>,
    root: PathBuf,
    working: AtomicBool,
}

impl EpubDesk {
    /// 前の起動で作りかけた本は、続きから作れないので失敗にする。
    pub(super) fn open(
        store: Arc<ServerStore>,
        library: Arc<Library>,
        root: PathBuf,
    ) -> Result<Arc<Self>, String> {
        std::fs::create_dir_all(&root)
            .map_err(|error| format!("EPUBの置き場を作れません: {error}"))?;
        store
            .connection()?
            .execute(
                "UPDATE epub_books SET status = 'failed', updated_at = ?1 WHERE status = 'building'",
                [now_ms()],
            )
            .map_err(db_error)?;
        let desk = Arc::new(Self {
            store,
            library,
            root,
            working: AtomicBool::new(false),
        });
        desk.tidy()?;
        // 名前の対応する行が無い物（途中で終わった一時ファイルなど）を残さない。
        for entry in std::fs::read_dir(&desk.root)
            .into_iter()
            .flatten()
            .flatten()
        {
            let path = entry.path();
            let id = path.file_stem().and_then(|stem| stem.to_str());
            let kept = id.is_some_and(|id| {
                path.extension()
                    .is_some_and(|extension| extension == "epub")
                    && desk
                        .status(id)
                        .is_ok_and(|status| status.as_deref() == Some("ready"))
            });
            if !kept {
                let _ = std::fs::remove_file(path);
            }
        }
        desk.start();
        Ok(desk)
    }

    fn library_id(&self) -> String {
        self.library.id.to_string()
    }

    fn path(&self, id: &str) -> PathBuf {
        self.root.join(format!("{id}.epub"))
    }

    fn status(&self, id: &str) -> Result<Option<String>, String> {
        self.store
            .connection()?
            .query_row(
                "SELECT status FROM epub_books WHERE request_id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)
    }

    /// 期限の過ぎた本を消す。
    fn tidy(&self) -> Result<(), String> {
        let now = now_ms();
        let conn = self.store.connection()?;
        let mut statement = conn
            .prepare(
                "UPDATE epub_books SET status = 'expired'
                 WHERE status = 'ready' AND updated_at < ?1 RETURNING request_id",
            )
            .map_err(db_error)?;
        let expired: Vec<String> = statement
            .query_map([now - KEEP_FILE_MS], |row| row.get(0))
            .and_then(Iterator::collect)
            .map_err(db_error)?;
        for id in expired {
            let _ = std::fs::remove_file(self.path(&id));
        }
        conn.execute(
            "DELETE FROM epub_books WHERE status IN ('expired', 'failed') AND updated_at < ?1",
            [now - KEEP_ROW_MS],
        )
        .map(drop)
        .map_err(db_error)
    }

    /// 題は頼んだときの物を控え、作り終えたら本の題に直す。
    pub(super) fn order(
        self: &Arc<Self>,
        device: &str,
        request_id: uuid::Uuid,
        order: &MobileEpubOrder,
        title: &str,
    ) -> Result<Ordered, String> {
        self.tidy()?;
        let id = request_id.to_string();
        let ordered = {
            let mut conn = self.store.connection()?;
            let tx = conn.transaction().map_err(db_error)?;
            let earlier = tx
                .query_row(
                    &format!(
                        "SELECT {COLUMNS} FROM epub_books
                         WHERE request_id = ?1 AND device_id = ?2 AND library_id = ?3"
                    ),
                    [&id, device, &self.library_id()],
                    book,
                )
                .optional()
                .map_err(db_error)?;
            if let Some(earlier) = earlier {
                let same = earlier.kind == order.kind
                    && earlier.target_id == order.target_id
                    && earlier.template == order.template
                    && earlier.writing_mode == order.writing_mode
                    && earlier.shrink_images == order.shrink_images;
                return Ok(if same {
                    Ordered::Book(Box::new(earlier))
                } else {
                    Ordered::Reused
                });
            }
            let held: i64 = tx
                .query_row(
                    "SELECT count(*) FROM epub_books
                     WHERE device_id = ?1 AND status IN ('waiting', 'building', 'ready')",
                    [device],
                    |row| row.get(0),
                )
                .map_err(db_error)?;
            if held >= MAX_BOOKS {
                return Ok(Ordered::TooMany);
            }
            // 作り直しは前の行に代わる。失敗や期限切れを二重に並べない。
            tx.execute(
                "DELETE FROM epub_books
                 WHERE device_id = ?1 AND library_id = ?2 AND kind = ?3 AND target_id = ?4
                   AND status IN ('failed', 'expired')",
                [device, &self.library_id(), &order.kind, &order.target_id],
            )
            .map_err(db_error)?;
            let now = now_ms();
            let inserted = tx.query_row(
                &format!(
                    "INSERT INTO epub_books
                       (request_id, device_id, library_id, kind, target_id, title, template,
                        writing_mode, shrink_images, status, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'waiting', ?10, ?10)
                     ON CONFLICT (request_id) DO NOTHING
                     RETURNING {COLUMNS}"
                ),
                params![
                    id,
                    device,
                    self.library_id(),
                    order.kind,
                    order.target_id,
                    title,
                    order.template,
                    order.writing_mode,
                    order.shrink_images,
                    now
                ],
                book,
            );
            let Some(inserted) = inserted.optional().map_err(db_error)? else {
                return Ok(Ordered::Reused);
            };
            tx.commit().map_err(db_error)?;
            Ordered::Book(Box::new(inserted))
        };
        self.start();
        Ok(ordered)
    }

    /// この端末がこの棚から頼んだ本。新しい順。
    pub(super) fn list(&self, device: &str) -> Result<Vec<MobileEpub>, String> {
        self.tidy()?;
        let conn = self.store.connection()?;
        let mut statement = conn
            .prepare(&format!(
                "SELECT {COLUMNS} FROM epub_books WHERE device_id = ?1 AND library_id = ?2
                 ORDER BY created_at DESC, rowid DESC LIMIT 200"
            ))
            .map_err(db_error)?;
        let rows = statement
            .query_map([device, &self.library_id()], book)
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db_error)
    }

    /// 一覧から外す。作っている途中なら、切れ目で止まる。
    pub(super) fn remove(&self, device: &str, id: &str) -> Result<(), String> {
        let removed = self
            .store
            .connection()?
            .execute(
                "DELETE FROM epub_books WHERE request_id = ?1 AND device_id = ?2 AND library_id = ?3",
                [id, device, &self.library_id()],
            )
            .map_err(db_error)?;
        if removed > 0 {
            let _ = std::fs::remove_file(self.path(id));
        }
        Ok(())
    }

    /// 受け取れる本のファイル。ほかの端末の本は返さない。
    pub(super) fn file(&self, device: &str, id: &str) -> Result<Option<PathBuf>, String> {
        self.tidy()?;
        let ready = self
            .store
            .connection()?
            .query_row(
                "SELECT 1 FROM epub_books
                 WHERE request_id = ?1 AND device_id = ?2 AND library_id = ?3 AND status = 'ready'",
                [id, device, &self.library_id()],
                |_| Ok(()),
            )
            .optional()
            .map_err(db_error)?;
        Ok(ready.map(|()| self.path(id)))
    }

    /// 待っている本があれば、作る係を一つだけ動かす。
    fn start(self: &Arc<Self>) {
        if self.working.swap(true, Ordering::AcqRel) {
            return;
        }
        let desk = Arc::clone(self);
        let spawned = std::thread::Builder::new()
            .name("piep-epub-desk".into())
            .spawn(move || desk.work());
        if let Err(error) = spawned {
            self.working.store(false, Ordering::Release);
            log::error!("EPUBを作るスレッドを作れません: {error}");
        }
    }

    fn work(self: Arc<Self>) {
        loop {
            match self.next() {
                Ok(Some((id, item))) => {
                    if let Err(error) = self.make(&id, &item) {
                        log::error!("EPUBを書き出せません: {error}");
                        if let Err(error) = self.fail(&id) {
                            log::error!("{error}");
                            break;
                        }
                    }
                }
                Ok(None) => {
                    self.working.store(false, Ordering::Release);
                    // 空だと見てから印を下ろすまでに届いた分を、取り残さない。
                    let more = self.waiting().unwrap_or(false);
                    if !more || self.working.swap(true, Ordering::AcqRel) {
                        return;
                    }
                }
                Err(error) => {
                    log::error!("{error}");
                    break;
                }
            }
        }
        self.working.store(false, Ordering::Release);
    }

    fn waiting(&self) -> Result<bool, String> {
        self.store
            .connection()?
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM epub_books WHERE status = 'waiting' AND library_id = ?1)",
                [self.library_id()],
                |row| row.get(0),
            )
            .map_err(db_error)
    }

    /// いちばん古い待ちを「作成中」にして返す。
    fn next(&self) -> Result<Option<(String, MobileEpub)>, String> {
        self.store
            .connection()?
            .query_row(
                &format!(
                    "UPDATE epub_books SET status = 'building', updated_at = ?2
                     WHERE request_id = (
                         SELECT request_id FROM epub_books
                         WHERE status = 'waiting' AND library_id = ?1
                         ORDER BY created_at, rowid LIMIT 1)
                     RETURNING {COLUMNS}"
                ),
                params![self.library_id(), now_ms()],
                |row| Ok((row.get(0)?, book(row)?)),
            )
            .optional()
            .map_err(db_error)
    }

    /// 進み具合を書く。行が消えていれば（取り下げられていれば）`false`。
    /// 書けなかっただけなら続ける。止めると、頼んだ端末には「作成中」のまま見え続ける。
    fn progress(&self, id: &str, done: u32, total: u32) -> bool {
        let written = self.store.connection().and_then(|conn| {
            conn.execute(
                "UPDATE epub_books SET done = ?2, total = ?3 WHERE request_id = ?1",
                params![id, done, total],
            )
            .map_err(db_error)
        });
        match written {
            Ok(changed) => changed > 0,
            Err(error) => {
                log::warn!("EPUBの進み具合を控えられません: {error}");
                true
            }
        }
    }

    fn fail(&self, id: &str) -> Result<(), String> {
        self.store
            .connection()?
            .execute(
                "UPDATE epub_books SET status = 'failed', updated_at = ?2 WHERE request_id = ?1",
                params![id, now_ms()],
            )
            .map(drop)
            .map_err(db_error)
    }

    fn make(&self, id: &str, item: &MobileEpub) -> Result<(), String> {
        let target: LibraryId = item
            .target_id
            .parse()
            .map_err(|_| "書き出す物の ID が正しくありません")?;
        let target = match item.kind.as_str() {
            "collection" => ShelfBook::Collection(target),
            _ => ShelfBook::Work(target),
        };
        let options = BookOptions {
            template: item.template.clone(),
            writing_mode: item.writing_mode.clone(),
            longest_edge: item.shrink_images.then_some(SHRUNK_EDGE),
        };
        let path = self.path(id);
        let built = build_shelf_book(
            &self.library,
            target,
            &options,
            &path,
            &mut |done, total| self.progress(id, done, total),
        )?;
        let Some(BuiltBook {
            title,
            file_name,
            missing,
            skipped_images,
        }) = built
        else {
            return Ok(());
        };
        let size = std::fs::metadata(&path)
            .map_err(|error| format!("作ったEPUBを読めません: {error}"))?
            .len();
        let kept = self
            .store
            .connection()?
            .execute(
                "UPDATE epub_books SET status = 'ready', title = ?2, file_name = ?3, missing = ?4,
                   skipped_images = ?5, size = ?6, updated_at = ?7 WHERE request_id = ?1",
                params![
                    id,
                    title,
                    file_name,
                    missing,
                    skipped_images,
                    size as i64,
                    now_ms()
                ],
            )
            .map_err(db_error)?;
        if kept == 0 {
            let _ = std::fs::remove_file(path);
        }
        Ok(())
    }
}

#[cfg(test)]
impl EpubDesk {
    /// 期限が過ぎたことにする。
    pub(super) fn age(&self, id: &str, days: i64) {
        self.store
            .connection()
            .unwrap()
            .execute(
                "UPDATE epub_books SET updated_at = updated_at - ?2 WHERE request_id = ?1",
                params![id, days * DAY_MS],
            )
            .unwrap();
    }
}
