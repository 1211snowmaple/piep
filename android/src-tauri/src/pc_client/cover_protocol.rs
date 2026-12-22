//! 表紙を `<img>` でそのまま読めるようにする。
//!
//! base64 にして IPC で渡すと、転送量が 3 割増え、JavaScript の文字列として抱えるので
//! 小さな上限しか持てず、スクロールで戻るたびに取り直していた。ここではバイト列のまま
//! WebView へ返し、取得したものは端末に残す。次からはサーバーへ行かずに出せる。

use super::image_validation::validate_display_image;
use super::offline::OfflineKey;
use super::{
    ASSET_TIMEOUT, MAX_ASSET_BYTES, PcClientState, SavedConnection, authenticated_get,
    bounded_response_bytes,
};
use piep_mobile_api::valid_entity_identity;
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};
use tauri::http::{Response, StatusCode, header};
use tauri::{AppHandle, Manager, Runtime, UriSchemeContext, UriSchemeResponder};
use tokio::sync::oneshot;

pub const SCHEME: &str = "pcimg";
const MAX_REMOTE_REQUESTS: usize = 6;
/// 表紙は 1 枚 20KB 前後。挿絵は端末の幅に縮めて数百 KB。合わせて読み返しの分を残せる。
const MAX_CACHE_BYTES: u64 = 300 * 1024 * 1024;
const TRIMMED_CACHE_BYTES: u64 = 240 * 1024 * 1024;
/// 版を持たない作者・シリーズの画像は、古くなったら裏で取り直す。
const ENTITY_REFRESH_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, PartialEq, Eq)]
enum Route {
    Remote {
        endpoint: String,
        refreshes: bool,
    },
    SavedCover {
        work_id: OfflineKey,
    },
    SavedEntity {
        work_id: OfflineKey,
        kind: String,
    },
    SavedCollection {
        work_id: OfflineKey,
        collection_id: String,
    },
    /// 棚の本文の画像。開いた文書の鍵と、その文書の中の画像の番号。
    ShelfPage {
        key: String,
        asset: usize,
    },
}

/// 取り直しを新しい要求から順に回す。速くスクロールすると、画面から消えた行の要求が
/// 溜まる。古いものから処理すると、今見えている表紙がいちばん後回しになる。
#[derive(Default)]
struct Limiter {
    state: Mutex<(usize, Vec<oneshot::Sender<()>>)>,
}

struct Permit<'a>(&'a Limiter);

impl Limiter {
    async fn acquire(&self) -> Permit<'_> {
        let waiting = {
            let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
            if state.0 < MAX_REMOTE_REQUESTS {
                state.0 += 1;
                None
            } else {
                let (sender, receiver) = oneshot::channel();
                state.1.push(sender);
                Some(receiver)
            }
        };
        if let Some(receiver) = waiting {
            let mut ticket = Ticket {
                limiter: self,
                receiver: Some(receiver),
            };
            if let Some(receiver) = ticket.receiver.as_mut() {
                let _ = receiver.await;
            }
            ticket.receiver = None;
        }
        Permit(self)
    }

    /// 空いた枠を、いちばん新しい待ちへ渡す。
    fn release(&self) {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        while let Some(next) = state.1.pop() {
            if next.send(()).is_ok() {
                return;
            }
        }
        state.0 -= 1;
    }
}

/// 待っている要求。枠を渡されたのに受け取る前に捨てられたら、枠を次へ返す。
struct Ticket<'a> {
    limiter: &'a Limiter,
    receiver: Option<oneshot::Receiver<()>>,
}

impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        if let Some(mut receiver) = self.receiver.take() {
            receiver.close();
            if receiver.try_recv().is_ok() {
                self.limiter.release();
            }
        }
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        self.0.release();
    }
}

pub struct CoverCacheState {
    dir: PathBuf,
    limiter: Limiter,
    index: Mutex<Option<CacheIndex>>,
}

#[derive(Default)]
struct CacheIndex {
    files: HashMap<PathBuf, (SystemTime, u64)>,
    oldest: BTreeSet<(SystemTime, PathBuf)>,
    bytes: u64,
}

impl CacheIndex {
    fn load(dir: &Path) -> std::io::Result<Self> {
        let mut index = Self::default();
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(index),
            Err(error) => return Err(error),
        };
        for entry in entries {
            let entry = entry?;
            let metadata = entry.metadata()?;
            if metadata.is_file() {
                index.insert(
                    entry.path(),
                    metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                    metadata.len(),
                );
            }
        }
        Ok(index)
    }

    fn insert(&mut self, path: PathBuf, modified: SystemTime, size: u64) {
        if let Some((old_time, old_size)) = self.files.insert(path.clone(), (modified, size)) {
            self.oldest.remove(&(old_time, path.clone()));
            self.bytes -= old_size;
        }
        self.bytes += size;
        self.oldest.insert((modified, path));
    }

    fn remove(&mut self, path: &Path) {
        if let Some((time, size)) = self.files.remove(path) {
            self.oldest.remove(&(time, path.to_path_buf()));
            self.bytes -= size;
        }
    }

    fn trim_to(&mut self, target: u64) {
        let mut failed = Vec::new();
        while self.bytes > target {
            let Some((time, path)) = self.oldest.pop_first() else {
                break;
            };
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => {
                    failed.push((time, path));
                    continue;
                }
            }
            if let Some((_, size)) = self.files.remove(&path) {
                self.bytes -= size;
            }
        }
        self.oldest.extend(failed);
    }
}

impl CoverCacheState {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            limiter: Limiter::default(),
            index: Mutex::new(None),
        }
    }

    /// ディレクトリを一度だけ索引化し、以後は書き込み時に増分で管理する。
    pub fn trim(&self) {
        let mut index = self.index.lock().unwrap_or_else(|error| error.into_inner());
        if index.is_none() {
            *index = CacheIndex::load(&self.dir).ok();
        }
        let Some(index) = index.as_mut() else {
            return;
        };
        if index.bytes > MAX_CACHE_BYTES {
            index.trim_to(TRIMMED_CACHE_BYTES);
        }
    }

    /// 受け取った画像を、頼んだときの接続のままなら残す。
    ///
    /// ディスクへの書き込みは接続の鍵の外で行う。鍵を握ったまま書くと、その間ほかの
    /// 要求が全部待つ。書いている間に接続が変わったら、書いた物を捨てる。
    fn store(
        &self,
        state: &PcClientState,
        generation: u64,
        file: &Path,
        mime: &str,
        bytes: &[u8],
    ) -> Result<(), StatusCode> {
        let unchanged = || {
            state
                .with_connection(generation, || Ok(()))
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
        };
        unchanged()?;
        self.write(file, mime, bytes);
        unchanged().inspect_err(|_| self.discard(file))
    }

    fn discard(&self, file: &Path) {
        let mut index = self.index.lock().unwrap_or_else(|error| error.into_inner());
        let _ = fs::remove_file(file);
        if let Some(index) = index.as_mut() {
            index.remove(file);
        }
    }

    fn write(&self, file: &Path, mime: &str, bytes: &[u8]) {
        self.write_with_limits(file, mime, bytes, MAX_CACHE_BYTES, TRIMMED_CACHE_BYTES);
    }

    fn write_with_limits(&self, file: &Path, mime: &str, bytes: &[u8], limit: u64, target: u64) {
        let size = (mime.len() + 1 + bytes.len()) as u64;
        if size > limit || fs::create_dir_all(&self.dir).is_err() {
            return;
        }
        // 同じ画像の同時取得や裏の更新も、一時ファイルを含めて容量を予約する。
        let mut guard = self.index.lock().unwrap_or_else(|error| error.into_inner());
        if guard.is_none() {
            *guard = CacheIndex::load(&self.dir).ok();
        }
        let Some(index) = guard.as_mut() else {
            return;
        };
        if index.bytes.saturating_add(size) > limit {
            index.trim_to(target.min(limit - size));
        }
        if index.bytes.saturating_add(size) > limit {
            return;
        }
        let temp = file.with_extension("tmp");
        let written = (|| -> std::io::Result<()> {
            let mut target = fs::File::create(&temp)?;
            target.write_all(mime.as_bytes())?;
            target.write_all(b"\n")?;
            target.write_all(bytes)
        })();
        if written.is_ok() && fs::rename(&temp, file).is_ok() {
            index.remove(&temp);
            index.insert(file.to_path_buf(), SystemTime::now(), size);
        } else {
            let _ = fs::remove_file(&temp);
            index.remove(&temp);
            if let Ok(metadata) = fs::metadata(&temp) {
                index.insert(
                    temp,
                    metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                    metadata.len(),
                );
            }
        }
    }
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = value.get(index + 1..index + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn safe_collection_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// 受け付ける形を限る。ここで組み立てる以外の経路へは出ていかない。
fn parse_route(path: &str) -> Option<Route> {
    if path.len() > 2048 {
        return None;
    }
    let decoded = percent_decode(path.trim_start_matches('/'))?;
    let parts: Vec<&str> = decoded.split('/').collect();
    match parts.as_slice() {
        // 棚の作品の表紙。端末の覚えとサーバーへの要求は同じ版を指す。
        ["shelf", library, work, snapshot, rest @ ..] if rest.is_empty() || rest == ["large"] => {
            let library = uuid::Uuid::parse_str(library).ok()?;
            let work = uuid::Uuid::parse_str(work).ok()?;
            let snapshot = uuid::Uuid::parse_str(snapshot).ok()?;
            Some(Route::Remote {
                endpoint: super::shelf::cover_endpoint(library, work, snapshot, !rest.is_empty()),
                refreshes: false,
            })
        }
        // 棚の作者のアイコン・ヘッダーとシリーズの表紙。版を持たないので、古くなったら取り直す。
        [
            "shelf-entity",
            library,
            kind @ ("people" | "series"),
            source,
            key,
            rest @ ..,
        ] if rest.is_empty() || (*kind == "people" && rest == ["banner"]) => {
            let library = uuid::Uuid::parse_str(library).ok()?;
            let key = percent_decode(key)?;
            if !valid_entity_identity(source, &key) {
                return None;
            }
            let mut query = url::form_urlencoded::Serializer::new(String::new());
            query.append_pair("provider", source);
            query.append_pair("key", &key);
            if !rest.is_empty() {
                query.append_pair("variant", "banner");
            }
            Some(Route::Remote {
                endpoint: format!("/api/libraries/{library}/{kind}/cover?{}", query.finish()),
                refreshes: true,
            })
        }
        // 棚のコレクションの表紙。コレクションの世代は端末の覚えの鍵で、変わると取り直す。
        [
            "shelf-collection",
            library,
            collection,
            slot @ ("single" | "file" | "tile-0" | "tile-1" | "tile-2" | "tile-3"),
            revision,
        ] => {
            let library = uuid::Uuid::parse_str(library).ok()?;
            let collection = uuid::Uuid::parse_str(collection).ok()?;
            revision.parse::<u64>().ok()?;
            Some(Route::Remote {
                endpoint: format!("/api/libraries/{library}/collections/{collection}/cover/{slot}"),
                refreshes: false,
            })
        }
        [
            "shelf-page",
            library,
            subject,
            epoch,
            generation,
            entity,
            "snapshot" | "edit",
            view,
            asset,
        ] => {
            for id in [library, subject, epoch, entity, view] {
                uuid::Uuid::parse_str(id).ok()?;
            }
            generation.parse::<u64>().ok()?;
            let asset: usize = asset.parse().ok().filter(|asset| *asset < 1_000_000)?;
            Some(Route::ShelfPage {
                key: parts[1..parts.len() - 1].join("/"),
                asset,
            })
        }
        ["saved", id, _generation] => Some(Route::SavedCover {
            work_id: OfflineKey::parse(id)?,
        }),
        [
            "saved-entity",
            id,
            kind @ ("people" | "series"),
            _generation,
        ] => Some(Route::SavedEntity {
            work_id: OfflineKey::parse(id)?,
            kind: (*kind).to_string(),
        }),
        ["saved-collection", id, collection, _generation] if safe_collection_id(collection) => {
            Some(Route::SavedCollection {
                work_id: OfflineKey::parse(id)?,
                collection_id: (*collection).to_string(),
            })
        }
        _ => None,
    }
}

fn respond(status: StatusCode, mime: Option<&str>, body: Vec<u8>) -> Response<Vec<u8>> {
    let mut builder = Response::builder().status(status);
    if let Some(mime) = mime {
        builder = builder
            .header(header::CONTENT_TYPE, mime)
            .header(header::CACHE_CONTROL, "private, max-age=86400");
    }
    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn failure(status: StatusCode) -> Response<Vec<u8>> {
    respond(status, None, Vec::new())
}

fn cache_path(dir: &Path, server: &str, path: &str) -> PathBuf {
    // 接続先が変わると同じ番号が別の作品を指す。接続先ごとに分ける。
    let mut hasher = Sha256::new();
    hasher.update(b"display-image-validation\0");
    hasher.update(server.as_bytes());
    hasher.update([0]);
    hasher.update(path.as_bytes());
    let name: String = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    dir.join(name)
}

fn read_cached(file: &Path) -> Option<(String, Vec<u8>)> {
    let data = fs::read(file).ok()?;
    let split = data.iter().position(|byte| *byte == b'\n')?;
    let mime = std::str::from_utf8(&data[..split]).ok()?.to_string();
    allowed_mime(&mime).then(|| (mime, data[split + 1..].to_vec()))
}

fn allowed_mime(mime: &str) -> bool {
    matches!(
        mime,
        "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "image/avif"
    )
}

async fn fetch_and_cache(
    state: &PcClientState,
    cache: &CoverCacheState,
    saved: &SavedConnection,
    generation: u64,
    file: &Path,
    endpoint: &str,
) -> Result<(String, Vec<u8>), StatusCode> {
    // 待ち行列の間に登録を変えた要求は送らない。送信先は、キャッシュの
    // パスを決めたときの接続そのものを使う。
    state
        .with_connection(generation, || Ok(()))
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let client = state
        .client(saved)
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let response = authenticated_get(&client, saved, endpoint, ASSET_TIMEOUT)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .filter(|value| allowed_mime(value))
        .ok_or(StatusCode::BAD_GATEWAY)?
        .to_string();
    let bytes = bounded_response_bytes(response, MAX_ASSET_BYTES)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    // 圧縮後は小さくても、展開すると端末のメモリを食い尽くす画像がある。
    validate_display_image(&bytes, &mime).map_err(|_| StatusCode::BAD_GATEWAY)?;
    // 通信中の A→B→A も世代で見分け、古い返事を別の接続の画像として残さない。
    cache.store(state, generation, file, &mime, &bytes)?;
    Ok((mime, bytes))
}

async fn serve_remote<R: Runtime>(
    app: &AppHandle<R>,
    path: &str,
    endpoint: &str,
    refreshes: bool,
) -> Response<Vec<u8>> {
    let cache = app.state::<CoverCacheState>();
    let state = app.state::<PcClientState>();
    let Ok((generation, Some(saved))) = state.connection_snapshot() else {
        return failure(StatusCode::SERVICE_UNAVAILABLE);
    };
    // 要求先も鍵に含め、版を指定する前に覚えた表紙を使い回さない。
    let file = cache_path(&cache.dir, &saved.url, &format!("{path}\0{endpoint}"));
    let Ok(cached) = state.with_connection(generation, || Ok(read_cached(&file))) else {
        return failure(StatusCode::SERVICE_UNAVAILABLE);
    };
    if let Some((mime, bytes)) = cached {
        let stale = refreshes
            && fs::metadata(&file)
                .and_then(|metadata| metadata.modified())
                .ok()
                .and_then(|time| time.elapsed().ok())
                .is_some_and(|age| age > ENTITY_REFRESH_AFTER);
        if stale {
            // 今あるものを先に出し、次に開いたときのために取り直す。
            let (app, endpoint) = (app.clone(), endpoint.to_string());
            tauri::async_runtime::spawn(async move {
                let cache = app.state::<CoverCacheState>();
                let _permit = cache.limiter.acquire().await;
                let state = app.state::<PcClientState>();
                let _ = fetch_and_cache(&state, &cache, &saved, generation, &file, &endpoint).await;
            });
        }
        return respond(StatusCode::OK, Some(&mime), bytes);
    }
    let _permit = cache.limiter.acquire().await;
    // 待っているあいだに同じ表紙が届いていることがある。
    let Ok(cached) = state.with_connection(generation, || Ok(read_cached(&file))) else {
        return failure(StatusCode::SERVICE_UNAVAILABLE);
    };
    if let Some((mime, bytes)) = cached {
        return respond(StatusCode::OK, Some(&mime), bytes);
    }
    match fetch_and_cache(&state, &cache, &saved, generation, &file, endpoint).await {
        Ok((mime, bytes)) => respond(StatusCode::OK, Some(&mime), bytes),
        Err(status) => failure(status),
    }
}

/// 棚の本文の画像。開いた文書の一式に載っているファイルだけを取りに行く。
/// 中身のハッシュで決まるので、接続先とハッシュで残す（改稿で古い絵が出ることはない）。
async fn serve_shelf_page<R: Runtime>(
    app: &AppHandle<R>,
    key: &str,
    asset: usize,
) -> Response<Vec<u8>> {
    use super::shelf_reader::{ShelfReaderState, fetch_image, image_target};
    let Some(target) = image_target(&app.state::<ShelfReaderState>(), key, asset) else {
        return failure(StatusCode::NOT_FOUND);
    };
    if target.file.length > MAX_ASSET_BYTES as u64 {
        return failure(StatusCode::BAD_GATEWAY);
    }
    let cache = app.state::<CoverCacheState>();
    let state = app.state::<PcClientState>();
    let Ok((generation, Some(saved))) = state.connection_snapshot() else {
        return failure(StatusCode::SERVICE_UNAVAILABLE);
    };
    let file = cache_path(
        &cache.dir,
        &saved.url,
        &format!("shelf-page/{}", target.id()),
    );
    let Ok(cached) = state.with_connection(generation, || Ok(read_cached(&file))) else {
        return failure(StatusCode::SERVICE_UNAVAILABLE);
    };
    if let Some((mime, bytes)) = cached {
        return respond(StatusCode::OK, Some(&mime), bytes);
    }
    let _permit = cache.limiter.acquire().await;
    let Ok(bytes) = fetch_image(&state, &target).await else {
        return failure(StatusCode::BAD_GATEWAY);
    };
    let Some(mime) = piep_storage::sniff_image(&bytes) else {
        return failure(StatusCode::BAD_GATEWAY);
    };
    if validate_display_image(&bytes, mime).is_err() {
        return failure(StatusCode::BAD_GATEWAY);
    }
    if let Err(status) = cache.store(&state, generation, &file, mime, &bytes) {
        return failure(status);
    }
    respond(StatusCode::OK, Some(mime), bytes)
}

async fn serve<R: Runtime>(app: &AppHandle<R>, path: &str) -> Response<Vec<u8>> {
    use super::offline::{OfflineState, saved_collection_cover, saved_cover, saved_entity_cover};
    let Some(route) = parse_route(path) else {
        return failure(StatusCode::NOT_FOUND);
    };
    let saved = match route {
        Route::Remote {
            endpoint,
            refreshes,
        } => return serve_remote(app, path, &endpoint, refreshes).await,
        Route::ShelfPage { key, asset } => return serve_shelf_page(app, &key, asset).await,
        Route::SavedCover { work_id } => saved_cover(&app.state::<OfflineState>(), &work_id).await,
        Route::SavedEntity { work_id, kind } => {
            saved_entity_cover(&app.state::<OfflineState>(), &work_id, &kind).await
        }
        Route::SavedCollection {
            work_id,
            collection_id,
        } => saved_collection_cover(&app.state::<OfflineState>(), &work_id, &collection_id).await,
    };
    match saved {
        Ok((mime, bytes)) => respond(StatusCode::OK, Some(&mime), bytes),
        Err(_) => failure(StatusCode::NOT_FOUND),
    }
}

pub fn handle<R: Runtime>(
    context: UriSchemeContext<'_, R>,
    request: tauri::http::Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = context.app_handle().clone();
    let path = request.uri().path().to_string();
    tauri::async_runtime::spawn(async move {
        responder.respond(serve(&app, &path).await);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use piep_mobile_api::MobileSearchRequest;

    #[test]
    fn entity_cover_routes_follow_the_shared_search_contract() {
        let library = uuid::Uuid::new_v4();
        for (source, key, expected) in [
            ("pixiv", "海".repeat(200), true),
            ("fanbox", "🌊".repeat(200), true),
            ("fanbox", "海".repeat(201), false),
            ("other", "海".repeat(200), false),
            ("pixiv", String::new(), false),
        ] {
            let contract = MobileSearchRequest {
                series_source: Some(source.into()),
                series_key: Some(key.clone()),
                ..MobileSearchRequest::default()
            };
            assert_eq!(contract.validate().is_ok(), expected);
            let path = format!("/shelf-entity/{library}/series/{source}/{key}");
            assert_eq!(parse_route(&path).is_some(), expected, "{path}");
        }
    }

    struct TestCipher;
    impl crate::secret_cipher::SecretCipher for TestCipher {
        fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, ()> {
            Ok(plain.to_vec())
        }
        fn open(&self, sealed: &[u8]) -> Result<Vec<u8>, ()> {
            Ok(sealed.to_vec())
        }
    }

    fn connection(url: String) -> SavedConnection {
        SavedConnection {
            url,
            fingerprint: None,
            certificate_der: None,
            token: "dummy".into(),
            device_id: "dummy".into(),
            device_name: "dummy".into(),
            capabilities: vec![],
        }
    }

    #[test]
    fn online_cover_reports_get_failures_as_unavailable() {
        use super::super::tests::{GET_FAILURES, local_connection};

        tauri::async_runtime::block_on(async {
            let root =
                std::env::temp_dir().join(format!("piep-cover-failures-{}", uuid::Uuid::new_v4()));
            let state =
                PcClientState::new(root.join("connection"), std::sync::Arc::new(TestCipher));
            let cache = CoverCacheState::new(root.join("covers"));
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            for (wire_response, code) in GET_FAILURES {
                let saved = local_connection(wire_response);
                *state.client.lock().unwrap() = Some((format!("{}|", saved.url), client.clone()));
                let file = cache_path(&cache.dir, &saved.url, "/cover");
                assert_eq!(
                    fetch_and_cache(&state, &cache, &saved, 0, &file, "/cover")
                        .await
                        .unwrap_err(),
                    StatusCode::SERVICE_UNAVAILABLE,
                    "{code}",
                );
            }
            assert!(!root.exists());
        });
    }

    #[test]
    fn queued_image_requests_do_not_follow_a_new_connection() {
        tauri::async_runtime::block_on(async {
            let root =
                std::env::temp_dir().join(format!("piep-cover-queue-{}", uuid::Uuid::new_v4()));
            let state =
                PcClientState::new(root.join("connection"), std::sync::Arc::new(TestCipher));
            let saved = connection("https://old.invalid".into());
            *state.saved.lock().unwrap() = Some(connection("https://new.invalid".into()));
            *state.connection_generation.lock().unwrap() = 1;
            let cache = CoverCacheState::new(root.join("covers"));
            let file = cache_path(&cache.dir, &saved.url, "/work/1");
            assert_eq!(
                fetch_and_cache(&state, &cache, &saved, 0, &file, "/api/libraries/01a1eeaa-0000-7000-8000-000000000001/works/01a1eeaa-0000-7000-8000-000000000002/cover")
                    .await
                    .unwrap_err(),
                StatusCode::SERVICE_UNAVAILABLE
            );
            assert!(!root.exists());
        });
    }

    #[test]
    fn an_image_received_after_registration_changes_is_not_cached() {
        use std::io::{BufRead, BufReader, Write};
        tauri::async_runtime::block_on(async {
            for change in [false, true] {
                let root = std::env::temp_dir()
                    .join(format!("piep-cover-flight-{}", uuid::Uuid::new_v4()));
                let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
                let saved = connection(format!("http://{}", listener.local_addr().unwrap()));
                let state = std::sync::Arc::new(PcClientState::new(
                    root.join("connection"),
                    std::sync::Arc::new(TestCipher),
                ));
                *state.saved.lock().unwrap() = Some(saved.clone());
                *state.client.lock().unwrap() = Some((
                    format!("{}|", saved.url),
                    reqwest::Client::builder()
                        .no_proxy()
                        .timeout(Duration::from_secs(3))
                        .build()
                        .unwrap(),
                ));
                let changed_state = state.clone();
                let server = std::thread::spawn(move || {
                    let (mut socket, _) = listener.accept().unwrap();
                    socket
                        .set_read_timeout(Some(Duration::from_secs(3)))
                        .unwrap();
                    let mut request = BufReader::new(&mut socket).lines();
                    let request_line = request.next().unwrap().unwrap();
                    assert!(
                        request_line
                            .starts_with(&format!("GET {} ", "/api/libraries/01a1eeaa-0000-7000-8000-000000000001/works/01a1eeaa-0000-7000-8000-000000000002/cover"))
                    );
                    let headers: Vec<_> = request
                        .map_while(Result::ok)
                        .take_while(|line| !line.is_empty())
                        .collect();
                    assert!(headers.iter().any(|line| {
                        line.split_once(": ").is_some_and(|(name, value)| {
                            name.eq_ignore_ascii_case("Authorization") && value == "Bearer dummy"
                        })
                    }));
                    if change {
                        *changed_state.connection_generation.lock().unwrap() += 1;
                    }
                    let image = include_bytes!("fixtures/apng-2-frames.png");
                    write!(socket, "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: image/png\r\nContent-Length: {}\r\n\r\n", image.len()).unwrap();
                    socket.write_all(image).unwrap();
                });
                let cache = CoverCacheState::new(root.join("covers"));
                let file = cache_path(&cache.dir, &saved.url, "/work/1");
                let result =
                    fetch_and_cache(&state, &cache, &saved, 0, &file, "/api/libraries/01a1eeaa-0000-7000-8000-000000000001/works/01a1eeaa-0000-7000-8000-000000000002/cover")
                        .await;
                server.join().unwrap();
                if change {
                    assert_eq!(result.unwrap_err(), StatusCode::SERVICE_UNAVAILABLE);
                    assert!(!file.exists());
                } else {
                    let (mime, bytes) = result.unwrap();
                    assert_eq!(read_cached(&file).unwrap(), (mime, bytes));
                    fs::remove_dir_all(root).unwrap();
                }
            }
        });
    }

    #[test]
    fn shelf_cover_routes_request_the_snapshot_from_the_path() {
        let (library, work, snapshot) = (
            "01a1eeaa-0000-7000-8000-000000000001",
            "01a1eeaa-0000-7000-8000-000000000002",
            "01a1eeaa-0000-7000-8000-000000000003",
        );
        assert_eq!(
            parse_route(&format!("/shelf%2F{library}%2F{work}%2F{snapshot}")),
            Some(Route::Remote {
                endpoint: format!(
                    "/api/libraries/{library}/works/{work}/cover?snapshot={snapshot}"
                ),
                refreshes: false
            })
        );
        assert_eq!(
            parse_route(&format!("/shelf%2F{library}%2F{work}%2F{snapshot}%2Flarge")),
            Some(Route::Remote {
                endpoint: format!(
                    "/api/libraries/{library}/works/{work}/cover?snapshot={snapshot}&size=large"
                ),
                refreshes: false
            })
        );
    }

    #[test]
    fn routes_only_accept_known_shapes() {
        let (library, work, snapshot) = (
            "01a1eeaa-0000-7000-8000-000000000001",
            "01a1eeaa-0000-7000-8000-000000000002",
            "01a1eeaa-0000-7000-8000-000000000003",
        );
        let document_key = format!("{library}/{work}/{snapshot}/7/{work}/edit/{snapshot}");
        assert_eq!(
            parse_route(&format!(
                "/shelf-page%2F{}%2F0",
                document_key.replace('/', "%2F")
            )),
            Some(Route::ShelfPage {
                key: document_key,
                asset: 0,
            })
        );
        assert_eq!(
            parse_route(&format!(
                "/shelf-entity%2F{library}%2Fpeople%2Fpixiv%2Fa%2520b%2Fbanner"
            )),
            Some(Route::Remote {
                endpoint: format!(
                    "/api/libraries/{library}/people/cover?provider=pixiv&key=a+b&variant=banner"
                ),
                refreshes: true
            })
        );
        assert_eq!(
            parse_route(&format!("/shelf-entity%2F{library}%2Fseries%2Ffanbox%2F9")),
            Some(Route::Remote {
                endpoint: format!("/api/libraries/{library}/series/cover?provider=fanbox&key=9"),
                refreshes: true
            })
        );
        assert_eq!(
            parse_route(&format!(
                "/shelf-collection%2F{library}%2F{work}%2Ftile-2%2F4"
            )),
            Some(Route::Remote {
                endpoint: format!("/api/libraries/{library}/collections/{work}/cover/tile-2"),
                refreshes: false
            })
        );
        for bad in [
            format!("/shelf%2F{library}%2F{work}%2F{snapshot}%2Fhuge"),
            format!("/shelf%2F{library}%2F..%2F{snapshot}"),
            format!("/shelf%2F{library}%2F{work}"),
            format!("/shelf-entity%2F{library}%2Fseries%2Fpixiv%2F9%2Fbanner"),
            format!("/shelf-entity%2F{library}%2Fpeople%2Fother%2F9"),
            "/shelf-entity%2Fnot-a-uuid%2Fpeople%2Fpixiv%2F9".to_string(),
            format!("/shelf-collection%2F{library}%2F{work}%2Ftile-4%2F4"),
            format!("/shelf-collection%2F{library}%2Fnot-a-uuid%2Ffile%2F4"),
            format!("/shelf-collection%2F{library}%2F{work}%2Ffile%2F-1"),
        ] {
            assert_eq!(parse_route(&bad), None, "{bad}");
        }
        let shelf = uuid::Uuid::now_v7();
        assert_eq!(
            parse_route(&format!("/saved%2F{shelf}%2F99")),
            Some(Route::SavedCover {
                work_id: OfflineKey(shelf)
            })
        );
        assert_eq!(
            parse_route(&format!("/saved-entity%2F{shelf}%2Fpeople%2F1")),
            Some(Route::SavedEntity {
                work_id: OfflineKey(shelf),
                kind: "people".into()
            })
        );
        assert_eq!(
            parse_route(&format!("/saved%2F{}%2F1", shelf.simple())),
            None
        );
        // 棚の外を指す形は受け付けない。
        for bad in [
            "/work%2F12%2F3%2Fabc",
            "/work%2F12%2F3%2Fabc%2Flarge",
            "/asset%2F12%2F5%2F1080%2F3%2Fabc",
            "/entity%2Fpeople%2Fpixiv%2Fa",
            "/collection%2Fabc-1%2Ftile-2%2F4",
            "/saved%2F7%2F99",
            "/etc%2Fpasswd",
            "/%zz",
        ] {
            assert_eq!(parse_route(bad), None, "{bad}");
        }
    }

    #[test]
    fn cached_files_are_scoped_by_server() {
        let dir = Path::new("covers");
        assert_ne!(
            cache_path(dir, "https://a/", "/work%2F1"),
            cache_path(dir, "https://b/", "/work%2F1")
        );
    }

    #[test]
    fn trimming_removes_the_oldest_first() {
        let dir = std::env::temp_dir().join(format!("piep-cover-trim-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for name in ["old", "new"] {
            fs::write(dir.join(name), vec![0u8; 100]).unwrap();
            std::thread::sleep(Duration::from_millis(30));
        }
        CacheIndex::load(&dir).unwrap().trim_to(100);
        assert!(!dir.join("old").exists());
        assert!(dir.join("new").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn runtime_writes_and_refreshes_stay_within_the_budget() {
        let dir = std::env::temp_dir().join(format!("piep-cover-budget-{}", uuid::Uuid::new_v4()));
        let cache = std::sync::Arc::new(CoverCacheState::new(dir.clone()));
        cache.trim();
        for number in 0..30 {
            let file = dir.join(format!("image-{}", number % 8));
            cache.write_with_limits(&file, "image/png", &[number; 100], 512, 384);
            let actual: u64 = fs::read_dir(&dir)
                .unwrap()
                .map(|entry| entry.unwrap().metadata().unwrap().len())
                .sum();
            assert!(actual <= 512);
            assert_eq!(cache.index.lock().unwrap().as_ref().unwrap().bytes, actual);
        }
        let threads: Vec<_> = (0..8)
            .map(|number| {
                let cache = cache.clone();
                std::thread::spawn(move || {
                    cache.write_with_limits(
                        &cache.dir.join("shared"),
                        "image/png",
                        &[number; 100],
                        512,
                        384,
                    );
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        let blocked = dir.join("blocked");
        fs::create_dir(&blocked).unwrap();
        cache.write_with_limits(&blocked, "image/png", &[0; 100], 512, 384);
        assert!(!blocked.with_extension("tmp").exists());
        let actual: u64 = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| {
                let metadata = entry.unwrap().metadata().unwrap();
                metadata.is_file().then_some(metadata.len())
            })
            .sum();
        assert!(actual <= 512);
        assert_eq!(cache.index.lock().unwrap().as_ref().unwrap().bytes, actual);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_indexing_is_retried_and_orphan_temporary_bytes_are_accounted_for() {
        let root = std::env::temp_dir().join(format!("piep-cover-index-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let dir = root.join("covers");
        fs::write(&dir, b"a file cannot be scanned as a cache directory").unwrap();
        let cache = CoverCacheState::new(dir.clone());
        cache.trim();
        assert!(cache.index.lock().unwrap().is_none());
        cache.write_with_limits(&dir.join("image"), "image/png", &[1; 100], 512, 384);
        assert!(cache.index.lock().unwrap().is_none());
        fs::remove_file(&dir).unwrap();
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("image.tmp"), [0; 64]).unwrap();
        cache.trim();
        assert_eq!(cache.index.lock().unwrap().as_ref().unwrap().bytes, 64);
        cache.write_with_limits(&dir.join("image"), "image/png", &[1; 100], 512, 384);
        assert!(!dir.join("image.tmp").exists());
        assert_eq!(
            cache.index.lock().unwrap().as_ref().unwrap().bytes,
            fs::metadata(dir.join("image")).unwrap().len()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_waiter_dropped_after_being_served_gives_its_turn_back() {
        tauri::async_runtime::block_on(async {
            let limiter = Limiter::default();
            let mut held = Vec::new();
            for _ in 0..MAX_REMOTE_REQUESTS {
                held.push(limiter.acquire().await);
            }
            let mut waiting = Box::pin(limiter.acquire());
            let mut context = std::task::Context::from_waker(std::task::Waker::noop());
            assert!(waiting.as_mut().poll(&mut context).is_pending());
            // 枠を渡したあと、受け取られる前に捨てる。
            held.pop();
            drop(waiting);
            held.push(limiter.acquire().await);
            drop(held);
            assert_eq!(limiter.state.lock().unwrap().0, 0);
        });
    }

    #[test]
    fn limiter_serves_the_newest_waiter_first() {
        tauri::async_runtime::block_on(async {
            let limiter = Limiter::default();
            let mut held = Vec::new();
            for _ in 0..MAX_REMOTE_REQUESTS {
                held.push(limiter.acquire().await);
            }
            let (old_sender, mut old_receiver) = oneshot::channel();
            let (new_sender, mut new_receiver) = oneshot::channel();
            limiter.state.lock().unwrap().1.push(old_sender);
            limiter.state.lock().unwrap().1.push(new_sender);
            held.pop();
            assert!(new_receiver.try_recv().is_ok());
            assert!(old_receiver.try_recv().is_err());
        });
    }
}
