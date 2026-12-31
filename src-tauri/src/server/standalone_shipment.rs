//! デスクトップ版から棚の写しを受け取り、次の起動で配る棚を入れ替える（単独サーバー）。
//!
//! 送り手は台帳（DB）の写しと、まだ持っていない実体だけを送る。台帳も 4 MiB ずつの部分に分けて
//! 実体と同じ口で送り、前に受け取った台帳と同じ部分は送らない（写しは頁の並びを保つので、
//! 少し変えただけなら変わった部分だけになる）。受け取りは一度に一つで、途中で
//! 切れても同じ棚の受け取りなら続きから受ける。揃ったら、受け取った実体といま配っている棚の
//! 実体（ハードリンクで共有）から検証済みの棚を別の世代に組み、次の起動でその世代を選ぶ
//! （見張り役のいるサーバーは自分で立ち上げ直す）。起動のときは、前の世代で保存した作品と、
//! 送ったあとに携帯が前の世代に書いた読書位置・お気に入りを新しい世代へ写してから配る。
//!
//! 携帯が棚を読む許可（`shelf.readers`）は、管理者が端末ごとに付け外しする。

use super::generations::{activate_locked, generation_path, generations};
use super::notify::{Event, Notifier};
use super::{edit_config, load_config, ReaderShelfConfig, ServerConfig, ServerPaths};
use crate::library::{
    protocol::Id, ContentFile, FileChunk, Fingerprint, Library, LibraryId, ObjectStore,
    ReusableObjects,
};
use crate::server::durable::write_atomic;
use crate::server::shelf_captures::{CaptureOffers, CapturePage};
use crate::server::store::ServerStore;
use piep_storage::{ChunkState, StoredEntry};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use toml_edit::{value, DocumentMut, Item, Table};

const INCOMING: &str = "shelf-incoming";
// 実体のアップロードに許す時間を越えて要求が来なければ、再開できる状態のまま更新を通す。
const RECEIVING_IDLE: Duration = Duration::from_secs(30 * 60);
/// 前に受け取った台帳の部分（次の受け取りで同じ部分を送らずに済ませる）。
const DATABASE_PARTS: &str = "shelf-database-parts";
const CURRENT: &str = "current.json";
const PENDING: &str = "shelf-pending.json";
const RESULTS: &str = "shelf-shipment-results";
const DATABASE: &str = "library.db";
/// 一度に問い合わせる実体の数の上限。
pub const MAX_QUERY_CHUNKS: usize = 4096;
/// 台帳の写しの大きさの上限。
const MAX_DATABASE_BYTES: u64 = 64 * 1024 * 1024 * 1024;

/// 受け取りの失敗。HTTP の応答へは呼び手が写す。
#[derive(Debug)]
pub enum ShipError {
    Invalid(&'static str),
    Conflict(&'static str),
    NotFound,
    Internal(String),
}

impl From<crate::library::Error> for ShipError {
    fn from(error: crate::library::Error) -> Self {
        Self::Internal(error.to_string())
    }
}
impl From<piep_storage::Error> for ShipError {
    fn from(error: piep_storage::Error) -> Self {
        Self::Internal(error.to_string())
    }
}
impl From<std::io::Error> for ShipError {
    fn from(error: std::io::Error) -> Self {
        Self::Internal(error.to_string())
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Current {
    id: String,
    library_id: LibraryId,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pending {
    shipment_id: String,
    library_id: LibraryId,
    previous: ShelfSource,
    next_generation: Id,
    works: u64,
}

/// 同じ棚の ID を持つ写しどうしを、配信する世代で区別する。
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ShelfSource {
    Absent,
    Local,
    Generation(Id),
}

impl ShelfSource {
    fn from_config(shelf: Option<&ReaderShelfConfig>) -> Self {
        match shelf.map(|settings| settings.generation) {
            None => Self::Absent,
            Some(None) => Self::Local,
            Some(Some(generation)) => Self::Generation(generation),
        }
    }

    fn root(&self, paths: &ServerPaths) -> Result<Option<PathBuf>, String> {
        match *self {
            Self::Absent => Ok(None),
            Self::Local => Ok(Some(paths.shelf())),
            Self::Generation(generation) => generation_path(paths, generation).map(Some),
        }
    }
}

/// 受け取りを始めた（続けた）ときの答え。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub shipment_id: String,
    pub resumed: bool,
}

/// 受け取りの進み具合。`state` は `idle`・`receiving`・`paused`・`assembling`・`ready`・`failed`。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentStatus {
    pub state: String,
    pub shipment_id: Option<String>,
    pub generation: Option<Id>,
    pub works: Option<u64>,
    /// 組み終えて、立ち上げ直しを頼んだか（偽なら手で立ち上げ直すと切り替わる）。
    pub restarting: Option<bool>,
    pub error: Option<String>,
    /// このサーバーが扱える棚の台帳の版。送り手はこれより新しい棚を送らない（組み立てで
    /// 断られ、送った分が無駄になる）。
    #[serde(default)]
    pub schema: Option<i64>,
    #[serde(default)]
    pub publication_by_id: bool,
}

/// 送信 ID ごとの公開の状態。確定した結果は棚の世代を片付けても残る。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShipmentResult {
    pub shipment_id: String,
    #[serde(flatten)]
    pub state: PublicationState,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PublicationState {
    Receiving,
    Assembling,
    Pending { restarting: bool },
    Published(PublishedShelf),
    Rejected { reason: Rejection },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PublishedShelf {
    pub sync_epoch: Id,
    pub works: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Rejection {
    AssemblyFailed,
    Interrupted,
    Superseded,
}

/// 問い合わせる実体（識別子は 16 進）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireChunk {
    pub id: String,
    pub length: u64,
}

impl WireChunk {
    pub fn parse(&self) -> Result<FileChunk, ShipError> {
        let id = Fingerprint::parse(&self.id)
            .map_err(|_| ShipError::Invalid("実体の識別子が正しくありません"))?;
        // 空のファイルは長さ 0 の実体を一つ持つ（保存の決まり）ので、0 は断らない。
        if id.to_string() != self.id || self.length > piep_storage::MAX_CHUNK_ORIGINAL_BYTES {
            return Err(ShipError::Invalid("実体の識別子が正しくありません"));
        }
        Ok(FileChunk {
            id,
            length: self.length,
        })
    }
}

type Restart = Arc<dyn Fn() + Send + Sync>;

/// 送信を受け始めた時点で手元にある実体。フォルダーの一覧から一度に求め、送り手に聞かれるたびに
/// 一つずつ探さない。
struct Held {
    /// 受け取ったものと、前に受け取った台帳の部分。受け取るたびに足す。
    received: Mutex<HashSet<Fingerprint>>,
    /// 配っている棚から使い回せる実体。
    served: Option<ReusableObjects>,
}

pub struct ShelfShipments {
    paths: ServerPaths,
    /// いま配っている棚（実体を共有し、送らずに済ませる）。
    served: Option<Arc<Library>>,
    /// 始める・台帳を書く・確定を一列に並べる。実体の受け取りは並べない。
    write: Arc<Mutex<()>>,
    status: Arc<Mutex<ShipmentStatus>>,
    last_receive_activity: Mutex<Option<Instant>>,
    /// 受け取っている送信の間に使い回す、手元の実体の一覧。
    held: Mutex<Option<(String, Arc<Held>)>>,
    captures: CaptureOffers,
    restart: OnceLock<Restart>,
    notifier: OnceLock<Arc<Notifier>>,
}

fn incoming(paths: &ServerPaths) -> PathBuf {
    paths.root.join(INCOMING)
}

fn database_parts(paths: &ServerPaths) -> Result<ObjectStore, ShipError> {
    Ok(ObjectStore::open(&paths.root.join(DATABASE_PARTS))?)
}

fn valid_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|parsed| parsed.to_string() == id)
}

/// 受信の開始を待たせない。排他中に集めた、もう使われない置き場だけを片付ける。
fn prune_incoming(root: &Path, keep: &str) -> std::io::Result<()> {
    let mut stale = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(id) = name.to_str() else { continue };
        if id != keep && valid_id(id) && entry.file_type()?.is_dir() {
            stale.push((id.to_owned(), entry.path()));
        }
    }
    if !stale.is_empty() {
        std::thread::Builder::new()
            .name("piep-shipment-cleanup".into())
            .spawn(move || {
                for (id, path) in stale {
                    match fs::remove_dir_all(path) {
                        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                            log::warn!("古い受け取りを片付けられません（{id}）: {error}");
                        }
                        _ => {}
                    }
                }
            })?;
    }
    Ok(())
}

impl ShelfShipments {
    pub fn new(paths: ServerPaths, served: Option<Arc<Library>>) -> Self {
        let generation = load_config(&paths)
            .ok()
            .and_then(|config| config.shelf)
            .and_then(|settings| settings.generation);
        let current = read_current(&paths).filter(|current| {
            read_result(&paths, &current.id).is_ok_and(|record| record.is_none())
        });
        let status = match (read_pending(&paths).ok().flatten(), current) {
            (Some(pending), _) => ShipmentStatus {
                state: "ready".into(),
                shipment_id: Some(pending.shipment_id),
                generation: Some(pending.next_generation),
                works: Some(pending.works),
                restarting: Some(false),
                ..Default::default()
            },
            (None, Some(current)) => ShipmentStatus {
                state: "receiving".into(),
                shipment_id: Some(current.id),
                generation,
                ..Default::default()
            },
            (None, None) => ShipmentStatus {
                state: "idle".into(),
                generation,
                ..Default::default()
            },
        };
        Self {
            captures: CaptureOffers::new(&paths.root),
            paths,
            served,
            write: Arc::new(Mutex::new(())),
            status: Arc::new(Mutex::new(status)),
            last_receive_activity: Mutex::new(None),
            held: Mutex::new(None),
            restart: OnceLock::new(),
            notifier: OnceLock::new(),
        }
    }

    /// 配っている棚で保存したもののうち、印 `cursor` より後のものを渡せるようにする。
    pub fn captures(&self, epoch: Id, cursor: &str) -> Result<CapturePage, ShipError> {
        let served = self.served.as_ref().ok_or(ShipError::NotFound)?;
        self.captures.page(served, epoch, cursor)
    }

    /// 渡しているものの実体を一つ返す。
    pub fn capture_chunk(&self, id: &str, chunk: &str) -> Result<Vec<u8>, ShipError> {
        self.captures.chunk(id, chunk)
    }

    /// 組み終えたあとに立ち上げ直す口（見張り役のいるサーバーだけ）。
    pub fn set_restart(&self, restart: Restart) {
        let _ = self.restart.set(restart);
    }

    /// 組めなかったことを知らせる口。
    pub(super) fn set_notifier(&self, notifier: Arc<Notifier>) {
        let _ = self.notifier.set(notifier);
    }

    /// 組み終えた棚が、次の起動で配られるのを待っているか。
    pub fn pending(&self) -> bool {
        self.paths.root.join(PENDING).is_file()
    }

    pub fn status(&self) -> ShipmentStatus {
        self.status_at(Instant::now())
    }

    fn status_at(&self, now: Instant) -> ShipmentStatus {
        let mut status = self
            .status
            .lock()
            .map(|status| status.clone())
            .unwrap_or_default();
        if status.state == "receiving" && !self.recent_receive_activity(now) {
            status.state = "paused".into();
        }
        status.schema = Some(crate::library::schema::VERSION);
        status.publication_by_id = true;
        status
    }

    pub fn result(&self, id: &str) -> Result<ShipmentResult, ShipError> {
        if !valid_id(id) {
            return Err(ShipError::NotFound);
        }
        let _write = self
            .write
            .lock()
            .map_err(|_| ShipError::Conflict("受け取りの途中です"))?;
        let record = read_result(&self.paths, id)?;
        let status = self.status();
        let state = match record {
            Some(state @ (PublicationState::Published(_) | PublicationState::Rejected { .. })) => {
                state
            }
            _ if read_pending(&self.paths)
                .map_err(ShipError::Internal)?
                .is_some_and(|pending| pending.shipment_id == id) =>
            {
                PublicationState::Pending {
                    restarting: status.shipment_id.as_deref() == Some(id)
                        && status.restarting == Some(true),
                }
            }
            Some(PublicationState::Assembling)
                if status.shipment_id.as_deref() == Some(id) && status.state == "assembling" =>
            {
                PublicationState::Assembling
            }
            Some(PublicationState::Assembling) => {
                // 起動時の復旧を完了できなかった。別の写しにこの番号を渡さない。
                PublicationState::Rejected {
                    reason: Rejection::Interrupted,
                }
            }
            None if read_current(&self.paths).is_some_and(|current| current.id == id) => {
                PublicationState::Receiving
            }
            _ => return Err(ShipError::NotFound),
        };
        Ok(ShipmentResult {
            shipment_id: id.into(),
            state,
        })
    }

    /// 受け取りか組み立ての途中か。自己更新はこれが済むのを待つ。
    pub fn busy(&self) -> bool {
        matches!(self.status().state.as_str(), "receiving" | "assembling")
    }

    fn recent_receive_activity(&self, now: Instant) -> bool {
        self.last_receive_activity.lock().map_or(true, |last| {
            last.is_some_and(|at| now.saturating_duration_since(at) < RECEIVING_IDLE)
        })
    }

    fn note_receive_activity(&self) {
        if let Ok(mut last) = self.last_receive_activity.lock() {
            *last = Some(Instant::now());
        }
    }

    fn assembling(&self) -> bool {
        self.status().state == "assembling"
    }

    fn dir(&self, id: &str) -> PathBuf {
        incoming(&self.paths).join(id)
    }

    fn received(&self, id: &str) -> Result<ObjectStore, ShipError> {
        Ok(ObjectStore::open(&self.dir(id).join("objects"))?)
    }

    fn require(&self, id: &str) -> Result<Current, ShipError> {
        match read_current(&self.paths) {
            Some(current)
                if current.id == id && valid_id(id) && read_result(&self.paths, id)?.is_none() =>
            {
                Ok(current)
            }
            _ => Err(ShipError::NotFound),
        }
    }

    /// 受け取りを始める。同じ棚の受け取りが残っていれば続ける。別の棚を配っていれば断る。
    pub fn open(&self, library_id: LibraryId) -> Result<Opened, ShipError> {
        let _write = self
            .write
            .lock()
            .map_err(|_| ShipError::Conflict("受け取りの途中です"))?;
        if self.assembling() {
            return Err(ShipError::Conflict("前に送られたライブラリを組んでいます"));
        }
        if read_pending(&self.paths)
            .map_err(ShipError::Internal)?
            .is_some()
        {
            return Err(ShipError::Conflict(
                "前に送られたライブラリの公開を待っています。サーバーの状態を確認してください",
            ));
        }
        let config = load_config(&self.paths).map_err(ShipError::Internal)?;
        if config
            .shelf
            .as_ref()
            .is_some_and(|settings| settings.library_id.get() != library_id)
        {
            return Err(ShipError::Conflict(
                "このサーバーは別のライブラリを配っています",
            ));
        }
        if let Some(current) = read_current(&self.paths) {
            let record = read_result(&self.paths, &current.id)?;
            if record.is_none()
                && current.library_id == library_id
                && self.dir(&current.id).is_dir()
            {
                self.note_receive_activity();
                self.set_status(ShipmentStatus {
                    state: "receiving".into(),
                    shipment_id: Some(current.id.clone()),
                    ..Default::default()
                });
                return Ok(Opened {
                    shipment_id: current.id,
                    resumed: true,
                });
            }
            match record {
                None => reject(&self.paths, &current.id, Rejection::Superseded)?,
                Some(PublicationState::Assembling) => {
                    reject(&self.paths, &current.id, Rejection::Interrupted)?;
                }
                _ => {}
            }
        }
        let root = incoming(&self.paths);
        let id = uuid::Uuid::now_v7().to_string();
        fs::create_dir_all(self.dir(&id).join("objects"))?;
        write_atomic(
            &root.join(CURRENT),
            &serde_json::to_vec(&Current {
                id: id.clone(),
                library_id,
            })
            .map_err(|error| ShipError::Internal(error.to_string()))?,
        )
        .map_err(ShipError::Internal)?;
        if let Err(error) = prune_incoming(&root, &id) {
            log::warn!("古い受け取りの片付けを始められません: {error}");
        }
        self.note_receive_activity();
        self.set_status(ShipmentStatus {
            state: "receiving".into(),
            shipment_id: Some(id.clone()),
            ..Default::default()
        });
        Ok(Opened {
            shipment_id: id,
            resumed: false,
        })
    }

    fn held(&self, id: &str, stores: &[&ObjectStore]) -> Result<Arc<Held>, ShipError> {
        let mut cached = self
            .held
            .lock()
            .map_err(|_| ShipError::Internal("手元の実体を調べられません".into()))?;
        if let Some((_, held)) = cached.as_ref().filter(|(cached, _)| cached == id) {
            return Ok(Arc::clone(held));
        }
        let mut received = HashSet::new();
        for store in stores {
            received.extend(store.stored_sizes()?.into_keys());
        }
        let held = Arc::new(Held {
            received: Mutex::new(received),
            served: match &self.served {
                Some(served) => Some(served.reusable_objects(
                    LibraryId::parse_str(id).map_err(|_| ShipError::NotFound)?,
                )?),
                None => None,
            },
        });
        *cached = Some((id.to_owned(), Arc::clone(&held)));
        Ok(held)
    }

    /// 使い回せる実体を検査し、無いものと壊れていたものを送り手に頼む。
    ///
    /// 配っている棚の実体は、置くときに中身を検証してあり、その後は変わらない。送信のたびに棚全体を
    /// 開いて展開すると 1 作品の変更でも数十分かかるので、ふだんはフォルダーの一覧の長さを台帳の
    /// 記録と照らし、送信ごとに選んだ一部と記録に合わないものだけ中身まで読む。受け取ったものと
    /// 台帳の部分は、いつも中身まで読む。
    pub fn needed(&self, id: &str, chunks: &[WireChunk]) -> Result<Vec<String>, ShipError> {
        self.require(id)?;
        if chunks.len() > MAX_QUERY_CHUNKS {
            return Err(ShipError::Invalid("一度に問い合わせる実体が多すぎます"));
        }
        let received = self.received(id)?;
        let parts = database_parts(&self.paths)?;
        let held = self.held(id, &[&received, &parts])?;
        let needed = piep_storage::in_shares(chunks, |chunks| {
            let mut needed = Vec::new();
            for wire in chunks {
                let chunk = wire.parse()?;
                let mut state = ChunkState::Missing;
                // 組み立てで先に読む置き場に破損があれば、新たに受信して優先する。
                let arrived = held
                    .received
                    .lock()
                    .map_or(true, |received| received.contains(&chunk.id));
                if arrived {
                    for store in [&received, &parts] {
                        state = store.inspect_chunk(&chunk)?;
                        if !matches!(state, ChunkState::Missing) {
                            break;
                        }
                    }
                }
                let reused = matches!(state, ChunkState::Missing)
                    && match &held.served {
                        Some(served) => served.contains(&chunk)?,
                        None => false,
                    };
                if !reused && !matches!(state, ChunkState::Verified) {
                    needed.push(wire.id.clone());
                }
            }
            Ok::<_, ShipError>(needed)
        })?
        .concat();
        self.note_receive_activity();
        Ok(needed)
    }

    /// 実体を一つ受け取る（圧縮したまま）。中身は受け取るときに確かめる。
    pub fn put_chunk(&self, id: &str, wire: &WireChunk, bytes: &[u8]) -> Result<(), ShipError> {
        self.require(id)?;
        let chunk = wire.parse()?;
        self.received(id)?
            .import_chunk(&chunk, std::io::Cursor::new(bytes))
            .map_err(|error| match error {
                piep_storage::Error::Integrity(_) => {
                    ShipError::Invalid("受け取った実体が識別子と一致しません")
                }
                other => ShipError::Internal(other.to_string()),
            })?;
        if let Ok(cached) = self.held.lock() {
            if let Some((_, held)) = cached.as_ref().filter(|(cached, _)| cached == id) {
                if let Ok(mut received) = held.received.lock() {
                    received.insert(chunk.id);
                }
            }
        }
        self.note_receive_activity();
        Ok(())
    }

    /// 受け取りを確定し、別のスレッドで棚を組む。進み具合は `status` で見る。
    pub fn commit(&self, id: &str, database: &ContentFile) -> Result<ShipmentStatus, ShipError> {
        let _write = self
            .write
            .lock()
            .map_err(|_| ShipError::Conflict("受け取りの途中です"))?;
        if self.assembling() {
            return Err(ShipError::Conflict("前に送られたライブラリを組んでいます"));
        }
        if self.pending() {
            return Err(ShipError::Conflict(
                "前に送られたライブラリの公開を待っています",
            ));
        }
        let current = self.require(id)?;
        if database.length > MAX_DATABASE_BYTES || database.validate_layout().is_err() {
            return Err(ShipError::Invalid("台帳の部分の並びが正しくありません"));
        }
        let config = load_config(&self.paths).map_err(ShipError::Internal)?;
        let previous = ShelfSource::from_config(config.shelf.as_ref());
        // 台帳の部分を、次の受け取りでも使えるよう台帳の部分の置き場へ移してから組み立てる。
        let context = |step: &'static str| {
            move |error: piep_storage::Error| ShipError::Internal(format!("{step}: {error}"))
        };
        let parts = database_parts(&self.paths)?;
        let received = self.received(id)?;
        for chunk in &database.chunks {
            let cached = parts
                .inspect_chunk(chunk)
                .map_err(context("台帳の部分を確かめられません"))?;
            if !matches!(cached, ChunkState::Verified) {
                let source = if received
                    .has_object(chunk.id)
                    .map_err(context("受け取った部分を探せません"))?
                {
                    &received
                } else if let Some(served) = &self.served {
                    if !served
                        .objects
                        .has_object(chunk.id)
                        .map_err(context("配信中のライブラリから台帳の部分を探せません"))?
                    {
                        return Err(ShipError::Invalid("台帳の部分が届いていません"));
                    }
                    &served.objects
                } else {
                    return Err(ShipError::Invalid("台帳の部分が届いていません"));
                };
                if matches!(cached, ChunkState::Damaged) {
                    let mut encoded = Vec::new();
                    source
                        .export_chunk(chunk, &mut encoded)
                        .map_err(context("台帳の部分を読み直せません"))?;
                    parts
                        .import_chunk(chunk, std::io::Cursor::new(encoded))
                        .map_err(context("台帳の部分を修復できません"))?;
                } else {
                    parts
                        .adopt_chunk(source, chunk)
                        .map_err(context("台帳の部分を移せません"))?;
                }
            }
        }
        let database_path = self.dir(id).join(DATABASE);
        if database_path.try_exists()? {
            fs::remove_file(&database_path)?;
        }
        parts
            .export_new(database, &database_path)
            .map_err(|error| match error {
                piep_storage::Error::Integrity(_) => {
                    ShipError::Invalid("受け取った台帳がハッシュと一致しません")
                }
                other => ShipError::Internal(format!("台帳を組み直せません: {other}")),
            })?;
        let keep: HashSet<Fingerprint> = database.chunks.iter().map(|chunk| chunk.id).collect();
        let database = database_path;
        let assembling = ShipmentStatus {
            state: "assembling".into(),
            shipment_id: Some(id.to_owned()),
            ..Default::default()
        };
        // 確定を受けた ID は別の写しに使い回さない。
        write_result(&self.paths, id, &PublicationState::Assembling)?;
        self.set_status(assembling.clone());
        let paths = self.paths.clone();
        let served = self.served.clone();
        let status = Arc::clone(&self.status);
        let write = Arc::clone(&self.write);
        let restart_cb = self.restart.get().cloned();
        let restart = restart_cb.is_some();
        let shipment = id.to_owned();
        let assemble_paths = paths.clone();
        let assemble_id = shipment.clone();
        let run = move || -> Result<Pending, String> {
            let paths = &assemble_paths;
            let parent = generations(paths);
            fs::create_dir_all(&parent).map_err(|error| error.to_string())?;
            let generation = Id::new(uuid::Uuid::now_v7()).map_err(|error| error.to_string())?;
            let destination = generation_path(paths, generation)?;
            let received = ObjectStore::open(&incoming(paths).join(&assemble_id).join("objects"))
                .map_err(|error| error.to_string())?;
            let works = Library::assemble_shipment(
                &destination,
                &database,
                &[&received, &parts],
                served.as_deref(),
                current.library_id,
            )
            .map_err(|error| error.to_string())?
            .works;
            Ok(Pending {
                shipment_id: assemble_id,
                library_id: current.library_id,
                previous,
                next_generation: generation,
                works,
            })
        };
        let notifier = self.notifier.get().cloned();
        if let Err(error) = std::thread::Builder::new()
            .name("piep-shelf-assembly".into())
            .spawn(move || {
                let result = run();
                let Ok(_write) = write.lock() else {
                    return;
                };
                let result = result.and_then(|pending| {
                    let bytes = serde_json::to_vec(&pending).map_err(|error| error.to_string())?;
                    write_atomic(&paths.root.join(PENDING), &bytes)?;
                    // 予約が残ることを確かめてから受信の置き場を片付ける。
                    if let Err(error) = fs::remove_dir_all(incoming(&paths)) {
                        log::warn!("公開を予約したライブラリの受け取りを片付けられません: {error}");
                    }
                    if let Err(error) = prune_parts(&paths, &keep) {
                        log::warn!("前の台帳の部分を片付けられません: {error:?}");
                    }
                    Ok(pending)
                });
                let next = match result {
                    Ok(Pending {
                        next_generation: generation,
                        works,
                        ..
                    }) => {
                        log::info!(
                            "送られたライブラリを組みました（{works} 作品）。次の起動で配ります"
                        );
                        ShipmentStatus {
                            state: "ready".into(),
                            shipment_id: Some(shipment),
                            generation: Some(generation),
                            works: Some(works),
                            restarting: Some(restart),
                            ..Default::default()
                        }
                    }
                    Err(error) => {
                        log::error!("送られたライブラリを組めません: {error}");
                        if let Err(error) = reject(&paths, &shipment, Rejection::AssemblyFailed) {
                            log::error!("送られたライブラリの結果を記録できません: {error:?}");
                        }
                        if let Some(notifier) = &notifier {
                            notifier.tell(Event::SyncFailed, Rejection::AssemblyFailed.text());
                        }
                        ShipmentStatus {
                            state: "failed".into(),
                            shipment_id: Some(shipment),
                            error: Some("サーバーでライブラリを組めませんでした".into()),
                            ..Default::default()
                        }
                    }
                };
                let ready = next.state == "ready";
                if let Ok(mut status) = status.lock() {
                    *status = next;
                }
                drop(_write);
                if ready {
                    if let Some(restart) = restart_cb {
                        restart();
                    }
                }
            })
        {
            self.set_status(ShipmentStatus {
                state: "failed".into(),
                shipment_id: Some(id.into()),
                ..Default::default()
            });
            reject(&self.paths, id, Rejection::AssemblyFailed)?;
            return Err(ShipError::Internal(error.to_string()));
        }
        Ok(assembling)
    }

    fn set_status(&self, next: ShipmentStatus) {
        if let Ok(mut status) = self.status.lock() {
            *status = next;
        }
    }
}

fn read_current(paths: &ServerPaths) -> Option<Current> {
    let bytes = fs::read(incoming(paths).join(CURRENT)).ok()?;
    let current: Current = serde_json::from_slice(&bytes).ok()?;
    valid_id(&current.id).then_some(current)
}

fn result_path(paths: &ServerPaths, id: &str) -> PathBuf {
    paths.root.join(RESULTS).join(format!("{id}.json"))
}

fn read_result(paths: &ServerPaths, id: &str) -> Result<Option<PublicationState>, ShipError> {
    match fs::read(result_path(paths, id)) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| ShipError::Internal(error.to_string())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn write_result(paths: &ServerPaths, id: &str, state: &PublicationState) -> Result<(), ShipError> {
    let path = result_path(paths, id);
    let bytes =
        serde_json::to_vec(state).map_err(|error| ShipError::Internal(error.to_string()))?;
    fs::create_dir_all(paths.root.join(RESULTS))?;
    write_atomic(&path, &bytes).map_err(ShipError::Internal)?;
    piep_storage::sync_directory(&paths.root)?;
    Ok(())
}

fn sync_results(paths: &ServerPaths) -> Result<(), ShipError> {
    piep_storage::sync_directory(&paths.root.join(RESULTS))?;
    piep_storage::sync_directory(&paths.root)?;
    Ok(())
}

fn reject(paths: &ServerPaths, id: &str, reason: Rejection) -> Result<(), ShipError> {
    write_result(paths, id, &PublicationState::Rejected { reason })
}

/// 台帳の部分の置き場は受け取りだけが使う（棚の実体ではない）。隔離を挟まずに消してよい。
fn prune_parts(paths: &ServerPaths, keep: &HashSet<Fingerprint>) -> Result<(), ShipError> {
    let parts = database_parts(paths)?;
    for listing in parts.listing()? {
        let stale = match listing.entry {
            StoredEntry::Object(id) => !keep.contains(&id),
            StoredEntry::Part | StoredEntry::Damaged => true,
            StoredEntry::Quarantined { .. } => false,
        };
        if stale {
            fs::remove_file(&listing.path)?;
        }
    }
    Ok(())
}

/// 起動のとき、置き場の錠を持ったまま呼ぶ。引き継ぎを済ませてから棚と同期の世代を切り替える。
/// 知らせることがあれば返す（通知の係はまだ動いていない）。
pub(super) fn apply_pending(paths: &ServerPaths) -> Option<(Event, String)> {
    record_outcome(paths, apply_pending_with(paths, |_| {}))
}

const PUBLISHED: &str = "ライブラリを公開";

/// 最後にライブラリを受け取って切り替えた時刻。記録が古くて消えていれば無い。
pub(crate) fn last_published(store: &super::super::store::ServerStore) -> Option<i64> {
    store
        .list_audit(Some("library"), Some(true), None, 200)
        .inspect_err(|error| log::warn!("ライブラリの公開の記録を読めません: {error}"))
        .ok()?
        .into_iter()
        .find(|entry| entry.action == PUBLISHED)
        .map(|entry| entry.at)
}

/// 起動時の切り替えの結果を、操作の記録に残す。
fn record_outcome(
    paths: &ServerPaths,
    outcome: Result<Option<Publication>, String>,
) -> Option<(Event, String)> {
    let store = super::super::store::ServerStore::open(&paths.store());
    let audit = |action: &str, ok: bool, detail: &str| match &store {
        Ok(store) => store.audit("library", action, "サーバー", None, ok, Some(detail)),
        Err(error) => log::warn!("ライブラリの公開を記録できません: {error}"),
    };
    match outcome {
        Ok(None) => None,
        Ok(Some(Publication::Published { shipment_id, works })) => {
            audit(
                PUBLISHED,
                true,
                &format!("送信 ID {shipment_id}・{works} 作品"),
            );
            Some((Event::SyncApplied, format!("{works} 作品を配っています")))
        }
        Ok(Some(Publication::Rejected {
            shipment_id,
            reason,
        })) => {
            audit(
                "ライブラリの公開を拒否",
                false,
                &format!("送信 ID {shipment_id}・{}", reason.text()),
            );
            Some((Event::SyncFailed, reason.text().into()))
        }
        Err(error) => {
            log::error!(
                "送られたライブラリの切り替え処理を完了できません。予約を残します: {error}"
            );
            // 中身のエラーにはパスが入りうるので、記録には決まった文だけを残す。
            let detail = "ライブラリの切り替え処理を完了できませんでした。次の起動で再試行します";
            audit("ライブラリの公開に失敗", false, detail);
            Some((Event::SyncFailed, detail.into()))
        }
    }
}

/// 起動時の切り替えの結果。前に記録した結果をもう一度片付けただけなら返さない。
#[derive(Debug, PartialEq, Eq)]
enum Publication {
    Published {
        shipment_id: String,
        works: u64,
    },
    Rejected {
        shipment_id: String,
        reason: Rejection,
    },
}

impl Rejection {
    /// 記録に載せる短い理由。
    fn text(self) -> &'static str {
        match self {
            Rejection::AssemblyFailed => "ライブラリを組めませんでした",
            Rejection::Interrupted => "受け取りの途中で止まりました",
            Rejection::Superseded => "引き継ぎ元のライブラリが変わりました",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum SwapStage {
    BeforeAdoption,
    AfterAdoption,
    AfterActivation,
}

fn read_pending(paths: &ServerPaths) -> Result<Option<Pending>, String> {
    match fs::read(paths.root.join(PENDING)) {
        Ok(bytes) => {
            let pending: Pending = serde_json::from_slice(&bytes)
                .map_err(|error| format!("ライブラリの切り替えの予約を読めません: {error}"))?;
            if !valid_id(&pending.shipment_id) {
                return Err("ライブラリの切り替えの予約にある送信 ID が正しくありません".into());
            }
            Ok(Some(pending))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("ライブラリの切り替えの予約を読めません: {error}")),
    }
}

/// 予約した世代は、携帯の変更を引き継ぐ起動時の処理で選ぶ。
pub(super) fn check_manual_activation(paths: &ServerPaths, generation: Id) -> Result<(), String> {
    if read_pending(paths)?.is_some_and(|pending| pending.next_generation == generation) {
        return Err(
            "受け取ったライブラリの切り替えが予約されています。サーバーを起動して切り替えてください".into(),
        );
    }
    Ok(())
}

fn apply_pending_with(
    paths: &ServerPaths,
    mut reached: impl FnMut(SwapStage),
) -> Result<Option<Publication>, String> {
    let result_error = |error| format!("ライブラリの公開結果を記録できません: {error:?}");
    let Some(pending) = read_pending(paths)? else {
        if let Some(current) = read_current(paths) {
            if read_result(paths, &current.id).map_err(result_error)?
                == Some(PublicationState::Assembling)
            {
                reject(paths, &current.id, Rejection::Interrupted).map_err(result_error)?;
                return Ok(Some(Publication::Rejected {
                    shipment_id: current.id,
                    reason: Rejection::Interrupted,
                }));
            }
        }
        return Ok(None);
    };
    let config = load_config(paths)?;
    let current = ShelfSource::from_config(config.shelf.as_ref());
    let target = ShelfSource::Generation(pending.next_generation);
    let record = read_result(paths, &pending.shipment_id).map_err(result_error)?;
    if matches!(record, Some(PublicationState::Rejected { .. })) {
        sync_results(paths).map_err(result_error)?;
        return clear_pending(paths).map(|()| None);
    }
    if matches!(record, Some(PublicationState::Published(_))) {
        sync_results(paths).map_err(result_error)?;
        if current == target {
            let previous = pending.previous.root(paths)?;
            prune_generations(paths, pending.next_generation, previous.as_deref());
        }
        return clear_pending(paths).map(|()| None);
    }
    if (current != target && current != pending.previous)
        || config
            .shelf
            .is_some_and(|settings| settings.library_id.get() != pending.library_id)
    {
        reject(paths, &pending.shipment_id, Rejection::Superseded).map_err(result_error)?;
        clear_pending(paths)?;
        return Ok(Some(Publication::Rejected {
            shipment_id: pending.shipment_id,
            reason: Rejection::Superseded,
        }));
    }
    let previous = pending.previous.root(paths)?;
    activate_locked(paths, pending.next_generation, |settings, new| {
        if new.id != pending.library_id {
            return Err("予約したライブラリの ID が一致しません".into());
        }
        let current = ShelfSource::from_config(settings);
        if current == ShelfSource::Generation(pending.next_generation) {
            // 配信先を書く前に引き継いだので、公開結果の記録から続ける。
            return Ok(());
        }
        if current != pending.previous {
            return Err("予約した引き継ぎ元と配信中のライブラリが一致しません".into());
        }
        reached(SwapStage::BeforeAdoption);
        if let Some(previous) = &previous {
            let old = Library::open_matching(previous, pending.library_id)
                .map_err(|error| format!("前のライブラリを開けません: {error}"))?;
            let carried = new
                .adopt_from_previous(&old)
                .map_err(|error| format!("前のライブラリの変更を写せません: {error}"))?;
            log::info!(
                "前のライブラリから保存を {} 件、読書位置を {} 件、お気に入りを {} 件写しました",
                carried.captures.added + carried.captures.updated,
                carried.positions,
                carried.favorites
            );
            let edits = ServerStore::open(&paths.store())?
                .carry_phone_edits(new, old.received_sequence().map_err(|e| e.to_string())?)
                .map_err(|error| format!("携帯の変更を写せません: {error}"))?;
            log::info!("携帯の監視とコレクションの変更を {edits} 件写しました");
            if carried.captures.conflicts > 0 {
                log::warn!(
                    "送られたライブラリにも別の版があり、前のライブラリの保存を {} 件写しませんでした",
                    carried.captures.conflicts
                );
            }
        }
        reached(SwapStage::AfterAdoption);
        Ok(())
    })?;
    reached(SwapStage::AfterActivation);
    let published = load_config(paths)?
        .shelf
        .filter(|settings| {
            settings.generation == Some(pending.next_generation)
                && settings.library_id.get() == pending.library_id
        })
        .ok_or("配信するライブラリの設定を確認できません")?;
    if let Some(previous) = &previous {
        // 移せなくても、配り始めてから索引を作り直すだけで済む。
        match take_search_index(paths, &pending, previous) {
            Ok(true) => log::info!("前のライブラリから検索の索引を引き継ぎました"),
            Ok(false) => log::info!("前のライブラリに引き継げる検索の索引がありません"),
            Err(error) => log::warn!("前のライブラリから検索の索引を引き継げません: {error}"),
        }
    }
    write_result(
        paths,
        &pending.shipment_id,
        &PublicationState::Published(PublishedShelf {
            sync_epoch: published.sync_epoch,
            works: pending.works,
        }),
    )
    .map_err(result_error)?;
    prune_generations(paths, pending.next_generation, previous.as_deref());
    clear_pending(paths)?;
    Ok(Some(Publication::Published {
        shipment_id: pending.shipment_id,
        works: pending.works,
    }))
}

/// 配る世代を選んだあと、配り始める前に、前の世代の検索の索引を移す。前の世代は次に選び直した
/// ときに索引を作り直す。
fn take_search_index(
    paths: &ServerPaths,
    pending: &Pending,
    previous: &Path,
) -> Result<bool, String> {
    let open = |root: &Path| {
        Library::open_matching(root, pending.library_id).map_err(|error| error.to_string())
    };
    let new = open(&generation_path(paths, pending.next_generation)?)?;
    new.take_search_index(&open(previous)?)
        .map_err(|error| error.to_string())
}

fn clear_pending(paths: &ServerPaths) -> Result<(), String> {
    fs::remove_file(paths.root.join(PENDING))
        .map_err(|error| format!("ライブラリの切り替えの予約を片付けられません: {error}"))
}

/// 今の世代と一つ前の世代だけを残す（実体はハードリンクで共有しているので、消えるのは
/// どちらにも使われていない実体と台帳だけ）。棚一つの実体は数十万あり、消すのを待つと配り始めが
/// 遅れるので、消す世代だけを決めて別のスレッドで消す。途中で止まった分は次の公開で消す。
fn prune_generations(paths: &ServerPaths, current: Id, previous: Option<&Path>) {
    let Ok(entries) = fs::read_dir(generations(paths)) else {
        return;
    };
    let current = current.get().to_string();
    let stale: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy() != current.as_str())
        .map(|entry| entry.path())
        .filter(|path| previous != Some(path.as_path()))
        .collect();
    if stale.is_empty() {
        return;
    }
    let remove = move || {
        for path in stale {
            match fs::remove_dir_all(&path) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    log::warn!(
                        "古いライブラリの世代を消せません（{}）: {error}",
                        path.display()
                    );
                }
                _ => {}
            }
        }
    };
    if let Err(error) = std::thread::Builder::new()
        .name("piep-generation-cleanup".into())
        .spawn(remove)
    {
        log::warn!("古いライブラリの世代の片付けを始められません: {error}");
    }
}

/// 設定を保存してから、同じ順序で配信中の棚にも許可を反映する。
pub fn set_reader(
    paths: &ServerPaths,
    device: &str,
    read: bool,
    apply: impl FnOnce(Option<Id>) -> Result<(), String>,
) -> Result<(), String> {
    edit_config(paths, |path| {
        let text = fs::read_to_string(path).map_err(|error| error.to_string())?;
        let config: ServerConfig = toml::from_str(&text).map_err(|error| error.to_string())?;
        let owner = config
            .shelf
            .as_ref()
            .map(|settings| settings.library_id)
            .ok_or("このサーバーはまだライブラリを配っていません")?;
        let mut document: DocumentMut = text
            .parse()
            .map_err(|error: toml_edit::TomlError| error.to_string())?;
        let settings = document
            .entry("shelf")
            .or_insert(Item::Table(Table::new()))
            .as_table_like_mut()
            .ok_or("ライブラリの配信設定が不正です")?;
        let readers = settings
            .entry("readers")
            .or_insert(Item::Table(Table::new()))
            .as_table_like_mut()
            .ok_or("ライブラリの配信設定が不正です")?;
        if read {
            readers.insert(device, value(owner.get().to_string()));
        } else {
            readers.remove(device);
        }
        let written = document.to_string();
        let next: ServerConfig = toml::from_str(&written).map_err(|error| error.to_string())?;
        next.validate()?;
        write_atomic(path, written.as_bytes())?;
        // 設定の錠を先に返すと、後から書かれた解除を古い許可で上書きできてしまう。
        apply(read.then_some(owner))
    })
}

#[cfg(test)]
#[path = "standalone_shipment_tests.rs"]
mod tests;
