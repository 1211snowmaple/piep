//! EPUB の書き出しをサーバーに頼み、出来た本を端末に受け取る。
//!
//! 作るのはサーバーで、端末は受け取って、ほかのアプリへ渡すだけ。受け取った本はサーバーの期限が
//! 過ぎても残るので、本ごとのフォルダーに名前と題を添えて置く。

use super::save_requests::connection;
use super::shelf::{ShelfScope, check_scope, library_changed, response_code};
use super::*;
use piep_library_protocol::Id;
use piep_mobile_api::{MobileEpub, MobileEpubOrder, ReaderErrorCode as ErrorCode};
use reqwest::StatusCode;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncWriteExt;

const MAX_LIST_BYTES: usize = 1024 * 1024;
/// 本を丸ごと受け取り終えるまで待つ長さ。
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60 * 60);
/// 本の大きさの上限。
const MAX_BOOK_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// 端末のファイル名は 255 バイトまで。同じ名前があるときに付く番号の分を空けておく。
const MAX_NAME_BYTES: usize = 230;
const BOOK_FILE: &str = "book.epub";
const PART_FILE: &str = "book.part";
const NOTE_FILE: &str = "book.json";

/// 端末に受け取った本。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedBook {
    request_id: String,
    title: String,
    file_name: String,
    size: u64,
}

pub struct EpubShelf {
    root: PathBuf,
    /// 受け取っている本と、中止の印。
    active: Mutex<HashMap<uuid::Uuid, Arc<AtomicBool>>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    request_id: String,
    done: u64,
    total: u64,
}

fn canceled() -> ClientError {
    ClientError {
        code: "canceled",
        message: "ダウンロードを中止しました",
    }
}

fn no_space() -> ClientError {
    ClientError {
        code: "device_storage",
        message: "端末に保存できません。空き容量を確認してください",
    }
}

fn refusal(status: StatusCode, code: Option<ErrorCode>) -> ClientError {
    match (status, code) {
        (StatusCode::CONFLICT, Some(ErrorCode::TooManyEpubs)) => ClientError {
            code: "too_many_epubs",
            message: "書き出したEPUBが多すぎます。受け取った物を一覧から消してください",
        },
        (StatusCode::CONFLICT, _) => library_changed(),
        (StatusCode::NOT_FOUND, _) => ClientError {
            code: "not_found",
            message: "サーバーに見つかりません。一覧を開き直してください",
        },
        _ => ClientError {
            code: "epub_refused",
            message: "サーバーがEPUBの書き出しを受け付けませんでした",
        },
    }
}

/// ほかのアプリへ渡すときの名前。長すぎる題は、末尾の取得元と番号を残して縮める。
fn book_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| {
            if c.is_control() || "/\\:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let stem = clean.strip_suffix(".epub").unwrap_or(&clean).trim();
    let (title, tail) = stem
        .rfind(" [")
        .filter(|at| stem.len() - at <= MAX_NAME_BYTES / 2)
        .map_or((stem, ""), |at| stem.split_at(at));
    let mut end = title
        .len()
        .min(MAX_NAME_BYTES.saturating_sub(tail.len() + ".epub".len()));
    while !title.is_char_boundary(end) {
        end -= 1;
    }
    let title = title[..end].trim_end_matches([' ', '.']);
    let title = if title.is_empty() { "EPUB" } else { title };
    format!("{title}{tail}.epub")
}

impl EpubShelf {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            active: Mutex::new(HashMap::new()),
        }
    }

    fn folder(&self, id: Id) -> PathBuf {
        self.root.join(id.get().to_string())
    }

    /// 受け取り終えた本。途中でアプリが終わって残った受け取りかけは、ここで片付ける。
    fn list(&self) -> Vec<DownloadedBook> {
        let Ok(active) = self.active.lock() else {
            return Vec::new();
        };
        let folders = std::fs::read_dir(&self.root).into_iter().flatten();
        folders
            .flatten()
            .filter_map(|entry| {
                let id: uuid::Uuid = entry.file_name().to_str()?.parse().ok()?;
                let folder = entry.path();
                let book = whole_book(&folder);
                if book.is_none() && !active.contains_key(&id) {
                    let _ = std::fs::remove_dir_all(&folder);
                }
                book
            })
            .collect()
    }

    /// 同じ本を二重に受け取らないよう、終わるまで印を持つ。
    fn begin(&self, id: Id) -> Result<Arc<AtomicBool>, ClientError> {
        let mut active = self.active.lock().map_err(|_| ClientError::storage())?;
        if active.contains_key(&id.get()) {
            return Err(ClientError {
                code: "already_downloading",
                message: "この本はダウンロードしています",
            });
        }
        let stop = Arc::new(AtomicBool::new(false));
        active.insert(id.get(), stop.clone());
        Ok(stop)
    }

    fn end(&self, id: Id) {
        if let Ok(mut active) = self.active.lock() {
            active.remove(&id.get());
        }
    }

    async fn receive(
        &self,
        mut response: reqwest::Response,
        id: Id,
        book: &DownloadedBook,
        stop: &AtomicBool,
        mut progress: impl FnMut(u64),
    ) -> Result<(), ClientError> {
        let folder = self.folder(id);
        tokio::fs::create_dir_all(&folder)
            .await
            .map_err(|_| no_space())?;
        let part = folder.join(PART_FILE);
        let mut file = tokio::fs::File::create(&part)
            .await
            .map_err(|_| no_space())?;
        let mut done = 0;
        while let Some(chunk) = response.chunk().await.map_err(|_| ClientError::offline())? {
            if stop.load(Ordering::Relaxed) {
                return Err(canceled());
            }
            done += chunk.len() as u64;
            if done > book.size {
                return Err(ClientError::protocol());
            }
            file.write_all(&chunk).await.map_err(|_| no_space())?;
            progress(done);
        }
        file.sync_all().await.map_err(|_| no_space())?;
        drop(file);
        if done != book.size {
            return Err(ClientError::offline());
        }
        let note = serde_json::to_vec(book).map_err(|_| ClientError::storage())?;
        tokio::fs::write(folder.join(NOTE_FILE), note)
            .await
            .map_err(|_| no_space())?;
        tokio::fs::rename(part, folder.join(BOOK_FILE))
            .await
            .map_err(|_| no_space())
    }

    async fn delete(&self, id: Id) -> Result<(), ClientError> {
        remove_folder(&self.folder(id)).await
    }
}

/// 最後まで受け取った本。
fn whole_book(folder: &Path) -> Option<DownloadedBook> {
    let note = std::fs::read(folder.join(NOTE_FILE)).ok()?;
    let book: DownloadedBook = serde_json::from_slice(&note).ok()?;
    let size = std::fs::metadata(folder.join(BOOK_FILE)).ok()?.len();
    (size == book.size).then_some(book)
}

async fn remove_folder(folder: &Path) -> Result<(), ClientError> {
    match tokio::fs::remove_dir_all(folder).await {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(ClientError::storage()),
        _ => Ok(()),
    }
}

/// サーバーが返した一覧や受け付けの答えを読む。断られたら、その理由を伝える。
async fn send<T: serde::de::DeserializeOwned>(
    state: &PcClientState,
    library: ShelfScope,
    method: reqwest::Method,
    rest: &str,
    body: Option<&MobileEpubOrder>,
) -> Result<T, ClientError> {
    let (client, saved) = connection(state, library)?;
    let library_id = library.library_id().get();
    let mut request = client
        .request(
            method,
            format!("{}/api/libraries/{library_id}/epubs{rest}", saved.url),
        )
        .bearer_auth(&saved.token)
        .timeout(REQUEST_TIMEOUT)
        .header("x-piep-subject-id", library.subject_id().get().to_string())
        .header("x-piep-sync-epoch", library.sync_epoch().get().to_string());
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request
        .send()
        .await
        .map_err(|error| ClientError::from_send(&error, saved.pinned()))?;
    let bytes = bounded_response_bytes(accepted(response, library).await?, MAX_LIST_BYTES).await?;
    serde_json::from_slice(&bytes).map_err(|_| ClientError::protocol())
}

async fn accepted(
    response: reqwest::Response,
    library: ShelfScope,
) -> Result<reqwest::Response, ClientError> {
    let status = response.status();
    if status.is_client_error()
        && status != StatusCode::UNAUTHORIZED
        && library.matches(response.headers())
    {
        return Err(refusal(status, response_code(response).await));
    }
    check_scope(response, library)
}

#[tauri::command]
pub async fn pc_epubs(
    state: State<'_, PcClientState>,
    library: ShelfScope,
) -> Result<Vec<MobileEpub>, ClientError> {
    send(&state, library, reqwest::Method::GET, "", None).await
}

#[tauri::command]
pub async fn pc_order_epub(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    order: MobileEpubOrder,
) -> Result<MobileEpub, ClientError> {
    send(&state, library, reqwest::Method::POST, "", Some(&order)).await
}

/// 書き出しを中止するか、サーバーの本を消す。端末に受け取った本は残る。
#[tauri::command]
pub async fn pc_remove_epub(
    state: State<'_, PcClientState>,
    library: ShelfScope,
    book: Id,
) -> Result<Vec<MobileEpub>, ClientError> {
    let rest = format!("/{}", book.get());
    send(&state, library, reqwest::Method::DELETE, &rest, None).await
}

#[tauri::command]
pub async fn pc_download_epub(
    app: AppHandle,
    state: State<'_, PcClientState>,
    shelf: State<'_, EpubShelf>,
    library: ShelfScope,
    book: MobileEpub,
) -> Result<(), ClientError> {
    let id = Id::new(
        book.request_id
            .parse()
            .map_err(|_| ClientError::protocol())?,
    )
    .map_err(|_| ClientError::protocol())?;
    let size = u64::try_from(book.size).unwrap_or(0);
    if size == 0 || size > MAX_BOOK_BYTES {
        return Err(ClientError::protocol());
    }
    let (client, saved) = connection(&state, library)?;
    let stop = shelf.begin(id)?;
    let wanted = DownloadedBook {
        request_id: id.get().to_string(),
        file_name: book_name(book.file_name.as_deref().unwrap_or(&book.title)),
        title: book.title,
        size,
    };
    let result = async {
        let response = client
            .get(format!(
                "{}/api/libraries/{}/epubs/{}/file",
                saved.url,
                library.library_id().get(),
                id.get()
            ))
            .bearer_auth(&saved.token)
            .timeout(DOWNLOAD_TIMEOUT)
            .send()
            .await
            .map_err(|error| ClientError::from_send(&error, saved.pinned()))?;
        let response = accepted(response, library).await?;
        let mut told = 0;
        shelf
            .receive(response, id, &wanted, &stop, |done| {
                // 画面には 1% 刻みで伝える。
                if done == size || done - told >= size / 100 {
                    told = done;
                    let progress = Progress {
                        request_id: wanted.request_id.clone(),
                        done,
                        total: size,
                    };
                    let _ = app.emit("epub-download-progress", progress);
                }
            })
            .await
    }
    .await;
    if result.is_err() {
        // 受け取りかけを残さない。
        let _ = shelf.delete(id).await;
    }
    shelf.end(id);
    result
}

#[tauri::command]
pub fn pc_cancel_epub_download(shelf: State<'_, EpubShelf>, book: Id) {
    if let Ok(active) = shelf.active.lock()
        && let Some(stop) = active.get(&book.get())
    {
        stop.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
pub async fn epub_downloaded(
    shelf: State<'_, EpubShelf>,
) -> Result<Vec<DownloadedBook>, ClientError> {
    Ok(shelf.list())
}

#[tauri::command]
pub async fn epub_delete(shelf: State<'_, EpubShelf>, book: Id) -> Result<(), ClientError> {
    shelf.delete(book).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn a_long_title_is_shortened_without_losing_what_tells_books_apart() {
        assert_eq!(book_name("題 [pixiv-1].epub"), "題 [pixiv-1].epub");
        let name = book_name(&format!("{} [pixiv-12345].epub", "長".repeat(120)));
        assert!(name.len() <= MAX_NAME_BYTES && name.ends_with("長 [pixiv-12345].epub"));
        assert_eq!(book_name("../a/b.epub"), ".._a_b.epub");
        assert_eq!(book_name(" .epub"), "EPUB.epub");
    }

    /// 決めた長さを名乗り、`body` を返して切る相手から受け取る。
    fn receive(body: &'static [u8], size: u64, stop: bool) -> (EpubShelf, Result<(), ClientError>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 4096]).unwrap();
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(body);
        });
        let root = std::env::temp_dir().join(format!("piep-epub-{}", uuid::Uuid::new_v4()));
        let shelf = EpubShelf::new(root);
        let id = Id::new(uuid::Uuid::new_v4()).unwrap();
        let book = DownloadedBook {
            request_id: id.get().to_string(),
            title: "題".into(),
            file_name: "題.epub".into(),
            size,
        };
        let result = tauri::async_runtime::block_on(async {
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let response = client
                .get(format!("http://{address}/"))
                .send()
                .await
                .unwrap();
            let stop = AtomicBool::new(stop);
            shelf.receive(response, id, &book, &stop, |_| {}).await
        });
        server.join().unwrap();
        (shelf, result)
    }

    #[test]
    fn only_a_book_received_whole_is_listed() {
        let (shelf, result) = receive(b"PK-book", 7, false);
        assert!(result.is_ok());
        let listed = shelf.list();
        assert_eq!((listed.len(), listed[0].title.as_str()), (1, "題"));
        let id = Id::new(listed[0].request_id.parse().unwrap()).unwrap();
        tauri::async_runtime::block_on(shelf.delete(id)).unwrap();
        assert!(shelf.list().is_empty());
        let _ = std::fs::remove_dir_all(&shelf.root);

        for (size, stop) in [(9, false), (3, false), (7, true)] {
            let (shelf, result) = receive(b"PK-book", size, stop);
            assert_eq!(result.unwrap_err().code == "canceled", stop);
            assert!(shelf.list().is_empty());
            let _ = std::fs::remove_dir_all(&shelf.root);
        }
    }

    #[test]
    fn a_book_cut_by_the_app_ending_is_cleared_but_not_one_still_coming() {
        let root = std::env::temp_dir().join(format!("piep-epub-{}", uuid::Uuid::new_v4()));
        let shelf = EpubShelf::new(root);
        let ids = [(); 2].map(|()| Id::new(uuid::Uuid::new_v4()).unwrap());
        for id in ids {
            std::fs::create_dir_all(shelf.folder(id)).unwrap();
            std::fs::write(shelf.folder(id).join(PART_FILE), b"PK").unwrap();
        }
        shelf.begin(ids[1]).unwrap();
        assert!(shelf.list().is_empty());
        assert!(!shelf.folder(ids[0]).exists());
        assert!(shelf.folder(ids[1]).join(PART_FILE).exists());
        let _ = std::fs::remove_dir_all(&shelf.root);
    }

    #[test]
    fn one_book_is_not_downloaded_twice_at_once() {
        let shelf = EpubShelf::new(PathBuf::new());
        let id = Id::new(uuid::Uuid::new_v4()).unwrap();
        shelf.begin(id).unwrap();
        assert_eq!(shelf.begin(id).unwrap_err().code, "already_downloading");
        shelf.end(id);
        assert!(shelf.begin(id).is_ok());
    }
}
