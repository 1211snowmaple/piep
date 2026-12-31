//! 単独サーバーの棚で保存した作品・作者・シリーズを、デスクトップ版の棚へ渡す。
//!
//! サーバーは、受け取った写しの番号より後に保存したものだけの部分写しを作り、台帳と実体の一覧を
//! 返す。デスクトップ版は手元に無い実体と台帳だけを受け取り、検査した写しに組み直してから、作品の
//! 単位で取り込む（`Library::adopt_captures` の決まり）。受け取ったところまでを印で覚える。

use super::shelf_send::{read_part, wire, PARALLEL_UPLOADS};
use super::standalone::shipment::{ShipError, WireChunk};
use super::sync_send::{
    admin_get_if_present, check_status, net_error, normalized_base, ClientCache, RemoteServer,
};
use crate::library::{
    protocol::Id, Archive, CaptureAdoption, ContentFile, FileChunk, Fingerprint, Library,
    LibraryId, ObjectStore,
};
use futures_util::{stream, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// サーバーの置き場の中で、渡す部分写しを置く場所。
const OFFERS: &str = "shelf-captures";
/// 一度に渡す保存の数。多ければ続きを次に渡す。
const PAGE: usize = 100;
const CHUNK_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// 渡すものの一覧。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturePage {
    pub library_id: LibraryId,
    /// 取り込んだあとに覚える印。
    pub cursor: String,
    pub more: bool,
    /// 新しい保存が無ければ無い。
    pub offer: Option<CaptureOffer>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureOffer {
    pub id: String,
    /// 部分写しの台帳の部分の並び。
    pub database: ContentFile,
    pub chunks: Vec<WireChunk>,
}

/// 作業フォルダー。中のファイルを閉じたあとに消えるよう、持ち主の最後の項目にする。
struct WorkDirectory(PathBuf);

impl Drop for WorkDirectory {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            log::warn!("保存した作品の受け渡しに使った写しを消せません: {error}");
        }
    }
}

struct Held {
    id: String,
    part: Archive,
    /// 渡してよい実体と、台帳の部分ならその位置。
    chunks: HashMap<Fingerprint, (FileChunk, Option<u64>)>,
    directory: WorkDirectory,
}

/// サーバーの側。渡している部分写しは一つだけ持つ。
pub struct CaptureOffers {
    root: PathBuf,
    held: Mutex<Option<Arc<Held>>>,
}

fn internal(error: impl std::fmt::Display) -> ShipError {
    ShipError::Internal(error.to_string())
}

impl CaptureOffers {
    pub fn new(root: &Path) -> Self {
        let root = root.join(OFFERS);
        // 前に動いていたときの残り。
        if let Err(error) = fs::remove_dir_all(&root) {
            if error.kind() != std::io::ErrorKind::NotFound {
                log::warn!("保存した作品の受け渡しの残りを消せません: {error}");
            }
        }
        Self {
            root,
            held: Mutex::new(None),
        }
    }

    /// 印 `cursor` より後に、配っている棚 `library` で保存したものを渡せるようにする。
    pub fn page(
        &self,
        library: &Library,
        epoch: Id,
        cursor: &str,
    ) -> Result<CapturePage, ShipError> {
        let mut held = self
            .held
            .lock()
            .map_err(|_| internal("受け渡しの鍵を取れません"))?;
        // 別の世代の印は、番号の意味が違うので使わない。
        let seen = cursor
            .split_once('.')
            .filter(|(from, _)| *from == epoch.get().to_string())
            .and_then(|(_, sequence)| sequence.parse::<i64>().ok())
            .unwrap_or(0);
        // 番号の無い棚では、どこからがサーバーでの保存か分からない。
        let received = library.received_sequence().map_err(internal)?;
        let range = match received {
            Some(received) => {
                let after = seen.max(received);
                library
                    .captures_until(after, PAGE)
                    .map_err(internal)?
                    .map(|until| (after, until))
            }
            None => None,
        };
        *held = None;
        let mark = |sequence: i64| format!("{}.{sequence}", epoch.get());
        let Some((after, until)) = range else {
            return Ok(CapturePage {
                library_id: library.id,
                cursor: mark(seen),
                more: false,
                offer: None,
            });
        };
        fs::create_dir_all(&self.root)?;
        let id = uuid::Uuid::now_v7().to_string();
        let directory = WorkDirectory(self.root.join(&id));
        fs::create_dir(&directory.0)?;
        let copy = directory.0.join("part");
        library
            .copy_captures(after, until, &copy)
            .map_err(internal)?;
        let part = Library::open_part(&copy).map_err(internal)?;
        let written = directory.0.join("library.db");
        let objects = part.ship_snapshot(&written).map_err(internal)?;
        let database = ObjectStore::plan(fs::File::open(&written)?)?;
        let mut chunks: HashMap<_, _> = objects
            .iter()
            .map(|chunk| (chunk.id, (chunk.clone(), None)))
            .collect();
        let mut at = 0;
        for chunk in &database.chunks {
            chunks.insert(chunk.id, (chunk.clone(), Some(at)));
            at += chunk.length;
        }
        let page = CapturePage {
            library_id: library.id,
            cursor: mark(until),
            more: library
                .captures_until(until, 1)
                .map_err(internal)?
                .is_some(),
            offer: Some(CaptureOffer {
                id: id.clone(),
                database,
                chunks: objects.iter().map(wire).collect(),
            }),
        };
        *held = Some(Arc::new(Held {
            id,
            part,
            chunks,
            directory,
        }));
        Ok(page)
    }

    /// 渡している部分写しの実体を一つ、圧縮したまま返す。
    pub fn chunk(&self, id: &str, chunk: &str) -> Result<Vec<u8>, ShipError> {
        let held = self
            .held
            .lock()
            .map_err(|_| internal("受け渡しの鍵を取れません"))?
            .clone()
            .filter(|held| held.id == id)
            .ok_or(ShipError::NotFound)?;
        let (chunk, at) = Fingerprint::parse(chunk)
            .ok()
            .and_then(|id| held.chunks.get(&id))
            .ok_or(ShipError::NotFound)?;
        Ok(match at {
            Some(at) => read_part(&held.directory.0.join("library.db"), *at, chunk)?,
            None => {
                let mut encoded = Vec::new();
                held.part.objects.export_chunk(chunk, &mut encoded)?;
                encoded
            }
        })
    }
}

/// 受け取って取り込んだ結果。
#[derive(Debug)]
pub(super) struct Received {
    pub adoption: CaptureAdoption,
    pub cursor: String,
    pub more: bool,
}

/// サーバーが印 `cursor` より後に保存したものを一組受け取り、`library` へ取り込む。
/// 棚を配っていないサーバーなら `None`。`work` は受け取りに使う作業フォルダー（終わったら消す）。
pub(super) async fn receive(
    clients: &ClientCache,
    remote: &RemoteServer,
    token: &str,
    library: Arc<Library>,
    work: &Path,
    cursor: &str,
) -> Result<Option<Received>, String> {
    let path = format!("shelf/captures?cursor={cursor}");
    let Some(page) = admin_get_if_present(clients, remote, token, &path).await? else {
        return Ok(None);
    };
    let page: CapturePage =
        serde_json::from_value(page).map_err(|_| "サーバーの応答を読み取れません".to_string())?;
    if page.library_id != library.id {
        return Err("サーバーのライブラリは、このライブラリの写しではありません".into());
    }
    let Some(offer) = page.offer else {
        return Ok(Some(Received {
            adoption: CaptureAdoption::default(),
            cursor: page.cursor,
            more: false,
        }));
    };
    let chunks = offer
        .chunks
        .iter()
        .map(|chunk| {
            chunk
                .parse()
                .map_err(|_| "サーバーの応答を読み取れません".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    offer
        .database
        .validate_layout()
        .map_err(|_| "サーバーの応答を読み取れません".to_string())?;

    // 中止や失敗で抜けても、作業フォルダーは消す。
    if work.exists() {
        fs::remove_dir_all(work).map_err(|error| format!("前の受け取りを消せません: {error}"))?;
    }
    fs::create_dir_all(work).map_err(|error| format!("受け取りの置き場を作れません: {error}"))?;
    let directory = Arc::new(WorkDirectory(work.to_owned()));
    let write_error = |error: piep_storage::Error| format!("受け取った実体を置けません: {error}");
    let prepared = Arc::clone(&directory);
    let shelf = Arc::clone(&library);
    let wanted = offer.database.chunks.clone();
    let (store, missing) = tokio::task::spawn_blocking(move || {
        let objects = prepared.0.join("objects");
        fs::create_dir(&objects)?;
        let store = ObjectStore::open(&objects)?;
        let (mut held, mut missing) = (Vec::new(), wanted);
        for chunk in chunks {
            if shelf.objects.has_object(chunk.id)? {
                held.push(chunk);
            } else {
                missing.push(chunk);
            }
        }
        store.adopt_chunks(&shelf.objects, &held)?;
        Ok::<_, piep_storage::Error>((Arc::new(store), missing))
    })
    .await
    .map_err(|_| "受け取りの用意が途中で止まりました".to_string())?
    .map_err(write_error)?;

    let client = clients.client(remote).await?;
    let base = format!(
        "{}/api/admin/shelf/captures/{}/chunks",
        normalized_base(&remote.url),
        offer.id
    );
    stream::iter(missing.into_iter().map(Ok::<_, String>))
        .try_for_each_concurrent(PARALLEL_UPLOADS, |chunk| {
            let (client, store, url) = (
                client.clone(),
                Arc::clone(&store),
                format!("{base}/{}", chunk.id),
            );
            async move {
                let response = client
                    .get(url)
                    .timeout(CHUNK_DOWNLOAD_TIMEOUT)
                    .bearer_auth(token)
                    .send()
                    .await
                    .map_err(net_error)?;
                let mut body = check_status(response)?.bytes_stream();
                let mut encoded = Vec::new();
                while let Some(bytes) = body.next().await {
                    encoded.extend_from_slice(&bytes.map_err(net_error)?);
                    if encoded.len() as u64 > piep_storage::MAX_ENCODED_CHUNK_BYTES {
                        return Err("サーバーから届いた実体が大きすぎます".into());
                    }
                }
                // 識別子と中身が合わなければ、ここで断る。
                tokio::task::spawn_blocking(move || {
                    store.import_chunk(&chunk, std::io::Cursor::new(encoded))
                })
                .await
                .map_err(|_| "受け取った実体を置けません".to_string())?
                .map_err(write_error)
            }
        })
        .await?;

    let adoption = tokio::task::spawn_blocking(move || {
        let written = directory.0.join("library.db");
        store.export_new(&offer.database, &written)?;
        let copy = directory.0.join("shelf");
        Library::assemble_shipment(&copy, &written, &[&store], None, library.id)?;
        let copy = Library::open_matching(&copy, library.id)?;
        library.adopt_received(&copy)
    })
    .await
    .map_err(|_| "取り込みが途中で止まりました".to_string())?
    .map_err(|error| error.to_string())?;
    Ok(Some(Received {
        adoption,
        cursor: page.cursor,
        more: page.more,
    }))
}
