//! 棚をアプリから開く。
//!
//! 棚は `PIEP_SHELF_DIR` か、アプリのフォルダーの中の `library`。無ければ空の棚を作る。
//! 開くのは起動の門の中、本文の検索の索引の同期は別のスレッドで進める（全棚では索引を
//! 初めて作るのに数分かかるので、画面を待たせない）。
//!
//! 画像（表紙・本文の画像）は `piep-library` の URI で、ファイルの識別子（中身の SHA-256）
//! から返す。画面は `convertFileSrc(識別子, "piep-library")` で URL にする。

use crate::analysis::{reader_outline, search_reader_pages};
use crate::library::{
    Fingerprint, Library, LibraryId, NextReadsKind, OrderKind, ResourceScope, WorkCard, WorkFilter,
    WorkListQuery,
};
use crate::library_entity::{EntityHead, SeriesFacetPage, TagCount};
use crate::library_entity_list::{CollectionSummary, EntityListPage, EntityRow, EntityScope};
use crate::library_search::{parse_query, SearchDecoration, SearchMatch, SearchPage, TextSearch};
use crate::library_view::{MediaView, RenderedDocument, VersionView};
use crate::models::{ReaderOutlineEntry, ReaderSearchHit};
use piep_mobile_api::MobileEntitySort;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Manager, State};

pub const DIR_ENV: &str = "PIEP_SHELF_DIR";
/// アプリのフォルダーの中の棚の場所。
pub const INSIDE_DIR: &str = "library";
pub const URI_SCHEME: &str = "piep-library";

/// 棚の状態。
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum ShelfState {
    /// まだ開いていない（起動の直後）。
    Starting,
    Opening {
        path: PathBuf,
    },
    /// 開いて、本文の検索の索引を同期している。一覧と作品は読めるが、本文の検索はまだ。
    Indexing {
        path: PathBuf,
    },
    Ready {
        path: PathBuf,
    },
    Failed {
        path: PathBuf,
        message: String,
    },
}

pub struct Shelf {
    status: Mutex<ShelfState>,
    library: OnceLock<Arc<Library>>,
    /// 最近ページに分けた本文。ページをめくるたびに本文全体を組み直さない。
    documents: Mutex<VecDeque<CachedDocument>>,
    /// 最近集計した作者・シリーズの一覧（条件・棚の世代・行）。ページをめくる・並べ替える・
    /// 件数を聞くたびに全作品を集め直さない。
    entity_rows: Mutex<VecDeque<CachedEntityRows>>,
    /// 検索欄の候補の、正規化で足す名前の束（棚の世代ごと）。
    suggestions: crate::library_suggest::SuggestionPool,
}

type CachedEntityRows = (String, i64, Arc<Vec<EntityRow>>);

/// 作者・シリーズの一覧の集計を覚えておく数。タブ二つと、絞り込みを行き来するぶん。
const ENTITY_ROWS_CACHE: usize = 4;
/// 検索語の長さの上限。検索欄（`libraryFilters.ts` の `MAX_SEARCH_LENGTH`）と同じにする。
const MAX_QUERY_CHARS: usize = 512;

type CachedDocument = (LibraryId, ResourceScope, Arc<RenderedDocument>);

/// ページに分けた本文を覚えておく数。作品の画面と読む画面は一度に一作品で、版を見比べても数冊。
const DOCUMENT_CACHE: usize = 4;

impl Default for Shelf {
    fn default() -> Self {
        Self {
            status: Mutex::new(ShelfState::Starting),
            library: OnceLock::new(),
            documents: Mutex::new(VecDeque::new()),
            entity_rows: Mutex::new(VecDeque::new()),
            suggestions: Default::default(),
        }
    }
}

impl Shelf {
    /// 開いてある棚から作る（単独サーバーが、配っている棚で仕事を動かす）。
    pub(crate) fn with_library(library: Arc<Library>) -> Self {
        let state = Self::default();
        let _ = state.library.set(library);
        state
    }
    fn set(&self, status: ShelfState) {
        if let Ok(mut slot) = self.status.lock() {
            *slot = status;
        }
    }

    pub fn status(&self) -> ShelfState {
        self.status
            .lock()
            .map(|slot| slot.clone())
            .unwrap_or(ShelfState::Starting)
    }

    /// 開いた棚。開いていなければ誤り。
    pub fn library(&self) -> Result<Arc<Library>, String> {
        self.library
            .get()
            .cloned()
            .ok_or_else(|| "ライブラリは開いていません".to_string())
    }

    /// 書いたあと、覚えていた集計を捨てる（件数・印が変わる）。
    pub(crate) fn forget_derived(&self) {
        if let Ok(mut rows) = self.entity_rows.lock() {
            rows.clear();
        }
        // 画像の取り直しは版を増やさずに中身を差し替えるので、組んだ本文も組み直す。
        if let Ok(mut documents) = self.documents.lock() {
            documents.clear();
        }
    }

    /// 本文の検索ができる棚。索引の同期が済むまでは誤り。
    fn searchable(&self) -> Result<Arc<Library>, String> {
        match self.status() {
            ShelfState::Ready { .. } => self.library(),
            ShelfState::Indexing { .. } => {
                Err("ライブラリの検索の索引を準備しています".to_string())
            }
            _ => Err("ライブラリは開いていません".to_string()),
        }
    }

    /// 版（または有効な編集）の本文をページに分けたもの。最近のものは覚えておく。
    fn document(
        &self,
        library: &Library,
        work: LibraryId,
        scope: ResourceScope,
        provider: &str,
    ) -> Result<Arc<RenderedDocument>, String> {
        let cached = self.documents.lock().ok().and_then(|documents| {
            documents
                .iter()
                .find(|(w, s, _)| *w == work && *s == scope)
                .map(|(_, _, document)| Arc::clone(document))
        });
        if let Some(document) = cached {
            return Ok(document);
        }
        let document = Arc::new(
            library
                .render_document(work, scope, provider)
                .map_err(|e| e.to_string())?,
        );
        if let Ok(mut documents) = self.documents.lock() {
            documents.retain(|(w, s, _)| !(*w == work && *s == scope));
            documents.push_front((work, scope, Arc::clone(&document)));
            documents.truncate(DOCUMENT_CACHE);
        }
        Ok(document)
    }

    /// 棚を開く。無ければ空の棚を作る。
    pub fn open(&self, path: &Path) -> Result<(), String> {
        self.set(ShelfState::Opening { path: path.into() });
        let opened = if path.join("library.json").is_file() {
            Library::open(path)
        } else {
            log::info!(
                "ライブラリが無いので、空のライブラリを作ります: {}",
                path.display()
            );
            Library::create(path)
        };
        let library = match opened {
            Ok(library) => Arc::new(library),
            Err(error) => {
                let message = format!("ライブラリを開けません: {error}");
                self.set(ShelfState::Failed {
                    path: path.into(),
                    message: message.clone(),
                });
                return Err(message);
            }
        };
        let _ = self.library.set(library);
        self.set(ShelfState::Indexing { path: path.into() });
        Ok(())
    }

    /// 本文の検索の索引を同期する。呼んだスレッドで最後まで進む。
    pub fn sync_index(&self, path: &Path) {
        let Ok(library) = self.library() else {
            return;
        };
        let started = std::time::Instant::now();
        match library.sync_search_index(&mut |_, _| {}) {
            Ok(report) => log::info!(
                "ライブラリの索引を同期しました: {} ms, {report:?}",
                started.elapsed().as_millis()
            ),
            Err(error) => {
                log::error!("ライブラリの索引を同期できません: {error}");
                self.set(ShelfState::Failed {
                    path: path.into(),
                    message: error.to_string(),
                });
                return;
            }
        }
        // 保存のたびに合わせるが、前回の起動で残った分もここで追いつかせる。
        super::library_health::schedule_semantic_sync(Arc::clone(&library));
        self.set(ShelfState::Ready { path: path.into() });
    }
}

/// 棚の場所。環境変数があればそれ、なければアプリのフォルダーの中の `library`。
pub fn library_dir(app_data: &Path) -> PathBuf {
    std::env::var_os(DIR_ENV)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| app_data.join(INSIDE_DIR))
}

/// 起動のときに呼ぶ。棚を開き（無ければ作る）、本文の検索の索引は別のスレッドで同期する。
pub fn open_for_startup(state: Arc<Shelf>, app_data: &Path) -> Result<(), String> {
    super::library_health::set_settings_dir(app_data);
    // 履歴の整理より前に読む（起動時の整理が残す件数を使う）。
    crate::advanced_settings::load(app_data);
    let path = library_dir(app_data);
    // 予約した復元は、棚を開く前に入れ替える。
    super::backup::apply_pending_restore(&path)?;
    state.open(&path)?;
    let (indexing, indexed_path) = (Arc::clone(&state), path.clone());
    let spawned = std::thread::Builder::new()
        .name("piep-library-index".into())
        .spawn(move || indexing.sync_index(&indexed_path));
    if let Err(error) = spawned {
        log::error!("ライブラリの索引を同期するスレッドを作れません: {error}");
        // 索引中のままにすると、画面が終わらない準備を待ち続ける。
        state.set(ShelfState::Failed {
            path,
            message: format!("検索の索引を準備できません: {error}"),
        });
    }
    Ok(())
}

/// `piep-library` の URI の要求に答える。パスはファイルの識別子（64 桁の 16 進）。
pub fn respond(state: &Shelf, path: &str) -> tauri::http::Response<Vec<u8>> {
    let respond = |status: u16, body: Vec<u8>, mime: Option<&str>| {
        let mut builder = tauri::http::Response::builder()
            .status(status)
            // 中身の SHA-256 で指すので、同じ URL の中身は変わらない。
            .header("Cache-Control", "private, max-age=31536000, immutable");
        if let Some(mime) = mime {
            builder = builder.header("Content-Type", mime);
        }
        builder
            .body(body)
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
    };
    let id = path.trim_start_matches('/');
    let Ok(id) = Fingerprint::parse(id) else {
        return respond(400, Vec::new(), None);
    };
    let Ok(library) = state.library() else {
        return respond(503, Vec::new(), None);
    };
    let file = match library.file(id) {
        Ok(file) => file,
        Err(_) => return respond(404, Vec::new(), None),
    };
    let mut bytes = Vec::with_capacity(file.length as usize);
    if let Err(error) = library.objects.export(&file, &mut bytes) {
        log::error!("ライブラリのファイルを読めません: {id}: {error}");
        return respond(500, Vec::new(), None);
    }
    // 分からなければ付けない（WebView に推測させず、画像としては表示されない）。
    let mime = piep_storage::sniff_image(&bytes);
    respond(200, bytes, mime)
}

/// 棚の状態（ない・開いている・索引の同期中・使える・失敗）。
#[tauri::command]
pub fn shelf_status(state: State<'_, Arc<Shelf>>) -> ShelfState {
    state.status()
}

fn parse_id(value: &str) -> Result<LibraryId, String> {
    LibraryId::parse_str(value).map_err(|_| "識別子が不正です".to_string())
}

/// お気に入り・更新の監視を変える。`request` は画面が一回の操作ごとに
/// 作る ID で、送り直しても二度書かない。
#[tauri::command]
pub async fn shelf_set_user_state(
    state: State<'_, Arc<Shelf>>,
    request: String,
    work: String,
    favorite: Option<bool>,
    watching: Option<bool>,
) -> Result<crate::library::UserState, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let (request, work) = (parse_id(&request)?, parse_id(&work)?);
        let current = library
            .user_state(work, library.id)
            .map_err(|e| e.to_string())?;
        let result = library
            .set_user_state(
                request,
                work,
                library.id,
                current.generation,
                crate::library::UserStateChange { favorite, watching },
            )
            .map_err(|e| e.to_string())?;
        state.forget_derived();
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// このアプリが棚へ書く読書位置の端末。棚ごとに決まる（携帯は端末ごとの識別を別に持つ）。
pub(crate) fn desktop_device(library: &Library) -> LibraryId {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("piep-desktop-device\0{}", library.id).as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    uuid::Builder::from_custom_bytes(bytes).into_uuid()
}

/// 前に送った写しの記録の番号（`shipped`、分からなければ 0）より後に、この棚が自分で作品の
/// `operation` を変えたか。分からなければ `None`。
fn changed_here(
    library: &Library,
    work: LibraryId,
    operation: &str,
    shipped: i64,
) -> Result<Option<bool>, String> {
    if shipped <= 0 {
        return Ok(None);
    }
    library
        .changed_here_since(work, operation, shipped)
        .map(Some)
        .map_err(|e| e.to_string())
}

/// 単独サーバーの棚で携帯が書いた読書位置を、この棚へ写す。前に送ってからこの棚で読み進めて
/// いなければ携帯の位置を写し、両方で読み進めていれば書いた時刻の新しいほうにする。書いた端末は
/// 携帯のまま残す（読む画面がほかの端末の位置として案内する）。この棚が書いた位置・この棚に
/// 載っていない作品・本文に無い位置は写さない。写したら真。
pub(crate) fn adopt_remote_reading(
    library: &Library,
    work: LibraryId,
    remote: &crate::library::ReadingPosition,
    shipped: i64,
) -> Result<bool, String> {
    let here = changed_here(library, work, "reading_position", shipped)?;
    // ほかの機械の棚から来た位置なので、この棚の読む画面のページ数で確かめてから写す。
    let count = |scope| {
        let provider = library.reading_provider(work)?;
        Ok(library
            .render_document(work, scope, &provider)?
            .page_count())
    };
    library
        .adopt_reading(
            work,
            library.id,
            remote,
            Some(desktop_device(library)),
            here,
            Some(&count),
        )
        .map_err(|e| e.to_string())
}

/// 単独サーバーの棚で携帯が付け外ししたお気に入りを、この棚へ写す。前に送ってからこの棚でも
/// 変えていれば、この棚の値を残す（次に送るときに携帯へ届く）。写したら真。
pub(crate) fn adopt_remote_favorite(
    library: &Library,
    work: LibraryId,
    favorite: bool,
    shipped: i64,
) -> Result<bool, String> {
    let here = changed_here(library, work, "user_state", shipped)?;
    library
        .adopt_favorite(work, library.id, favorite, here)
        .map_err(|e| e.to_string())
}

/// ページの中の行（`shared/readerAnchor.ts` の `SharedLine`）。`part` は 0〜1。
#[derive(Clone, Copy, Serialize, Deserialize)]
pub struct ShelfLine {
    mark: u64,
    part: f64,
}

/// 棚の読書位置を、読む画面の形（ページは 1 から、ページの中の割合は 0〜1）で。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfReading {
    pub page: u64,
    pub ratio: f64,
    /// 画面の上端にあった行。あれば割合より先に使う。
    pub line: Option<ShelfLine>,
    pub finished: bool,
    /// このアプリが書いた位置か。そうなら端末に残した細かい位置のほうを使う。
    pub mine: bool,
    /// ミリ秒。
    pub updated_at: i64,
}

fn location_scope(location: &crate::library::ReadingLocation) -> ResourceScope {
    match location {
        crate::library::ReadingLocation::Source { snapshot, .. } => {
            ResourceScope::Snapshot(*snapshot)
        }
        crate::library::ReadingLocation::Edit { edit, .. } => ResourceScope::Edit(*edit),
    }
}

fn from_ppm(value: u32) -> f64 {
    f64::from(value) / f64::from(crate::library::PAGE_RATIO_SCALE)
}

fn to_ppm(value: f64) -> u32 {
    (value * f64::from(crate::library::PAGE_RATIO_SCALE)).round() as u32
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfReadingState {
    generation: String,
    position: Option<ShelfReading>,
    /// ほかの端末が位置を消した時刻（ミリ秒）。手元に残る途中の位置と新しさを比べる。
    cleared_at: Option<i64>,
}

/// 読書位置と世代。別の版・編集の位置は表示せず、書き込みの照合に使う世代は返す。
#[tauri::command]
pub async fn shelf_reading_position(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
    snapshot: Option<LibraryId>,
) -> Result<ShelfReadingState, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let card = library.work_card(work).map_err(|e| e.to_string())?;
        let position = library
            .reading_position(work, library.id)
            .map_err(|e| e.to_string())?;
        let scope = scope_of(&card, snapshot);
        let cleared_at = position.updated_at.filter(|_| {
            position.location.is_none() && position.device != Some(desktop_device(&library))
        });
        let progress = position
            .location
            .as_ref()
            .filter(|location| location_scope(location) == scope)
            .and_then(|location| {
                let anchor = match location {
                    crate::library::ReadingLocation::Source { anchor, .. }
                    | crate::library::ReadingLocation::Edit { anchor, .. } => anchor,
                };
                let crate::library::ReadingAnchor::Page {
                    page,
                    ratio_ppm,
                    line,
                } = anchor
                else {
                    return None;
                };
                Some(ShelfReading {
                    page: page + 1,
                    ratio: from_ppm(*ratio_ppm),
                    line: line.map(|line| ShelfLine {
                        mark: line.mark,
                        part: from_ppm(line.part_ppm),
                    }),
                    finished: position.finished,
                    mine: position.device == Some(desktop_device(&library)),
                    updated_at: position.updated_at.unwrap_or(0),
                })
            });
        Ok(ShelfReadingState {
            generation: position.generation.to_string(),
            position: progress,
            cleared_at,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfReadingChange {
    request: LibraryId,
    work: LibraryId,
    snapshot: Option<LibraryId>,
    page: Option<u64>,
    ratio: f64,
    line: Option<ShelfLine>,
    finished: bool,
    /// 読む画面が位置を読んだとき、またはその画面が最後に書いたときの世代。
    expected: String,
}

/// この棚の読書位置を、サーバーから読む携帯へも早めに届ける。
fn reading_changed(app: &AppHandle) {
    if let Some(server) = app.try_state::<Arc<crate::server::desktop::DesktopServer>>() {
        server.reading_changed();
    }
}

/// 読書位置を書く。ページを省いた更新は位置を消す。成功した更新の世代を返す。
#[tauri::command]
pub async fn shelf_set_reading_position(
    app: AppHandle,
    state: State<'_, Arc<Shelf>>,
    change: ShelfReadingChange,
) -> Result<String, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let ShelfReadingChange {
            request,
            work,
            snapshot,
            page,
            ratio,
            line,
            finished,
            expected,
        } = change;
        let expected: i64 = expected.parse().map_err(|_| "読書位置の世代が不正です")?;
        let library = state.library()?;
        let card = library.work_card(work).map_err(|e| e.to_string())?;
        let (location, reader_pages) = if let Some(page) = page {
            let inside = |value: f64| (0.0..=1.0).contains(&value);
            if page == 0 || !inside(ratio) || line.is_some_and(|line| !inside(line.part)) {
                return Err("読書位置が不正です".to_string());
            }
            let anchor = crate::library::ReadingAnchor::Page {
                page: page - 1,
                ratio_ppm: to_ppm(ratio),
                line: line.map(|line| crate::library::PageLine {
                    mark: line.mark,
                    part_ppm: to_ppm(line.part),
                }),
            };
            let scope = scope_of(&card, snapshot);
            // 開いている本文を使い、読む画面が組んだページ数で確かめる。
            let pages = state
                .document(&library, work, scope, &card.provider)?
                .page_count();
            let location = match scope {
                ResourceScope::Snapshot(snapshot) => {
                    crate::library::ReadingLocation::Source { snapshot, anchor }
                }
                ResourceScope::Edit(edit) => crate::library::ReadingLocation::Edit { edit, anchor },
            };
            (Some(location), Some(pages))
        } else {
            (None, None)
        };
        let position = library
            .set_reading_position(crate::library::ReadingUpdate {
                request,
                work,
                user: library.id,
                device: desktop_device(&library),
                expected,
                location,
                finished,
                reader_pages,
            })
            .map_err(|e| e.to_string())?;
        reading_changed(&app);
        Ok(position.generation.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 読書中から外す、または読了を取り消す（読書位置を消す）。頼まれたほうの状態でなくなった
/// 作品（選んだあとに読み終えた、など）は何もしない。途中でほかの端末が書いた作品は飛ばす。外した作品の数を返す。
#[tauri::command]
pub async fn shelf_clear_reading_positions(
    app: AppHandle,
    state: State<'_, Arc<Shelf>>,
    works: Vec<LibraryId>,
    finished: bool,
) -> Result<usize, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let mut cleared = 0;
        for work in works {
            let current = library
                .reading_position(work, library.id)
                .map_err(|e| e.to_string())?;
            if current.finished != finished || (!finished && current.location.is_none()) {
                continue;
            }
            match library.set_reading_position(crate::library::ReadingUpdate {
                request: LibraryId::now_v7(),
                work,
                user: library.id,
                device: desktop_device(&library),
                expected: current.generation,
                location: None,
                finished: false,
                reader_pages: None,
            }) {
                Ok(_) => cleared += 1,
                Err(crate::library::Error::GenerationConflict { .. }) => {}
                Err(error) => return Err(error.to_string()),
            }
        }
        if cleared > 0 {
            reading_changed(&app);
        }
        Ok(cleared)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 作品を棚から外す。保存版・編集・コレクションの行は残る。
/// 本文の検索の索引からは、続けて同期して消す。
#[tauri::command]
pub async fn shelf_remove_work(
    state: State<'_, Arc<Shelf>>,
    request: String,
    work: String,
) -> Result<(), String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let (request, work) = (parse_id(&request)?, parse_id(&work)?);
        let generation = library
            .library_item_generation(work)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "ライブラリに載っていない作品です".to_string())?;
        library
            .remove_work(request, work, generation)
            .map_err(|e| e.to_string())?;
        state.forget_derived();
        if let Err(error) = library.sync_search_index(&mut |_, _| {}) {
            log::error!("外した作品を検索の索引から消せません: {error}");
        }
        super::library_health::schedule_semantic_sync(Arc::clone(&library));
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 一覧の一件と、画面が表紙を引くための識別子。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardView {
    #[serde(flatten)]
    pub card: WorkCard,
    /// 表紙のファイルの識別子（16 進）。`convertFileSrc(…, "piep-library")` で URL になる。
    pub cover_file: Option<String>,
    /// 作者のアイコンのファイルの識別子（16 進）。表紙と同じく URL にする。
    pub author_icon_file: Option<String>,
}

impl CardView {
    /// 一覧の一件を、画面が読む形にする。
    fn of(card: &WorkCard) -> Self {
        Self {
            card: card.clone(),
            cover_file: card.cover.map(|cover| cover.to_string()),
            author_icon_file: card.author_icon.map(|icon| icon.to_string()),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchView {
    #[serde(flatten)]
    pub page: SearchPage,
    /// `page.page.items` と同じ順。
    pub cards: Vec<CardView>,
}

/// 一覧・本文の検索。語がなければ一覧（`tag:` などの書き方だけでもよい）で、索引の同期中でも読める。
/// `person` は取得元の作者の指名（ライブラリの絞り込みの `personSource`・`personKey`）。
#[tauri::command]
pub async fn shelf_search(
    state: State<'_, Arc<Shelf>>,
    search: TextSearch,
    mut query: WorkListQuery,
    person: Option<SeriesKey>,
) -> Result<SearchView, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        // 書き方（`tag:` など）だけで語のない問い合わせは一覧なので、索引の同期中でも読める。
        let library = if parse_query(&search.text).text.trim().is_empty() {
            state.library()?
        } else {
            state.searchable()?
        };
        if let Some(person) = person {
            let provider = person
                .provider
                .ok_or_else(|| "作者の指名には取得元が要ります".to_owned())?;
            match library
                .entity_by_key(crate::library::EntityKind::Person, &provider, &person.key)
                .map_err(|e| e.to_string())?
            {
                Some(id) if query.filter.person.is_none_or(|current| current == id) => {
                    query.filter.person = Some(id)
                }
                // 棚にない作者・画面の作者と別の作者の作品はない。
                _ => query.filter.works = Some(Vec::new()),
            }
        }
        let page = library
            .search_works(&search, &query)
            .map_err(|e| e.to_string())?;
        let cards = page.page.items.iter().map(CardView::of).collect();
        Ok(SearchView { page, cards })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 一ページぶんの一致した箇所と理由。
#[tauri::command]
pub async fn shelf_decorations(
    state: State<'_, Arc<Shelf>>,
    text: String,
    matches: Vec<SearchMatch>,
) -> Result<Vec<SearchDecoration>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        state
            .searchable()?
            .search_decorations(&text, &matches)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 作品の画面の頭と版の一覧。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkView {
    #[serde(flatten)]
    pub card: CardView,
    /// 取得元の説明（HTML のこともある）。なければ抜粋。
    pub caption: Option<String>,
    /// 取得元の作者の ID。作者の画面へのリンクに使う。
    pub author_key: Option<String>,
    /// 取得元のシリーズの ID。
    pub series_key: Option<String>,
    /// 保存した版（古い順）。
    pub versions: Vec<VersionView>,
    /// 有効な編集の基準の版の番号。編集が無ければ None。今の版より古ければ、読む画面が
    /// 「編集版（v… 基準）」と出す。
    pub edit_base_version: Option<i64>,
    /// 取得元を最後に確かめた時刻（ミリ秒）。
    pub last_checked_at: Option<i64>,
}

/// 作品の画面の頭（一覧の項目・説明・作者とシリーズの ID）と、保存した版。
#[tauri::command]
pub async fn shelf_work(state: State<'_, Arc<Shelf>>, work: LibraryId) -> Result<WorkView, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let head = library.work_head(work).map_err(|e| e.to_string())?;
        Ok(WorkView {
            edit_base_version: head.edit_base_version,
            last_checked_at: head.last_checked_at,
            caption: head.caption,
            author_key: head.author_key,
            series_key: head.series_key,
            card: CardView::of(&head.card),
            versions: head.versions,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 見る保存状態。版を指せばその版、指さなければ今読む本文（有効な編集があればそれ）。
fn scope_of(card: &WorkCard, snapshot: Option<LibraryId>) -> ResourceScope {
    match (snapshot, card.edit_id) {
        (Some(snapshot), _) => ResourceScope::Snapshot(snapshot),
        (None, Some(edit)) => ResourceScope::Edit(edit),
        (None, None) => ResourceScope::Snapshot(card.snapshot_id),
    }
}

/// 本文の一ページ。読む画面の一ページ（`ReaderContentPage`）の形。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentPageView {
    /// 0 から。
    pub page: usize,
    pub page_count: usize,
    /// 画像は `data-local-path` にファイルの識別子（添付は `識別子/印`）を持つ。
    pub html: String,
    /// 本文全体の平文の字数。
    pub total_plain_text_chars: usize,
    /// pixiv の原稿のページが何ページ目（0 から）から始まるか。
    pub source_page_starts: Vec<usize>,
}

/// 本文の一ページの HTML。`snapshot` を省くと今読む本文。
#[tauri::command]
pub async fn shelf_content(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
    snapshot: Option<LibraryId>,
    page: usize,
) -> Result<ContentPageView, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let card = library.work_card(work).map_err(|e| e.to_string())?;
        let scope = scope_of(&card, snapshot);
        let document = state.document(&library, work, scope, &card.provider)?;
        let page_count = document.page_count();
        let page = page.min(page_count - 1);
        Ok(ContentPageView {
            page,
            page_count,
            html: document.pages.get(page).cloned().unwrap_or_default(),
            total_plain_text_chars: document.text_chars,
            source_page_starts: document.source_page_starts.clone(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 本文全体の見出し（読む画面の目次）。`snapshot` を省くと今読む本文。
#[tauri::command]
pub async fn shelf_outline(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
    snapshot: Option<LibraryId>,
) -> Result<Vec<ReaderOutlineEntry>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let card = library.work_card(work).map_err(|e| e.to_string())?;
        let document = state.document(&library, work, scope_of(&card, snapshot), &card.provider)?;
        Ok(reader_outline(&document.pages))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 本文内検索（読む画面）。カタカナとひらがなを畳み、ページごとの一致を返す。
#[tauri::command]
pub async fn shelf_search_content(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
    snapshot: Option<LibraryId>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<ReaderSearchHit>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let card = library.work_card(work).map_err(|e| e.to_string())?;
        let document = state.document(&library, work, scope_of(&card, snapshot), &card.provider)?;
        Ok(search_reader_pages(
            &document.pages,
            &query,
            limit.unwrap_or(50),
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct NeighborCardView {
    #[serde(flatten)]
    pub card: CardView,
    /// 今読む本文の途中に、保存した位置がある（続きから開ける）。
    pub resumable: bool,
}

fn neighbor_card(library: &Library, card: &WorkCard) -> Result<NeighborCardView, String> {
    let position = library
        .reading_position(card.id, library.id)
        .map_err(|error| error.to_string())?;
    let resumable = !position.finished
        && position.location.as_ref().is_some_and(|location| {
            let anchor = match location {
                crate::library::ReadingLocation::Source { anchor, .. }
                | crate::library::ReadingLocation::Edit { anchor, .. } => anchor,
            };
            location_scope(location) == scope_of(card, None)
                && matches!(anchor, crate::library::ReadingAnchor::Page { .. })
        });
    Ok(NeighborCardView {
        card: CardView::of(card),
        resumable,
    })
}

/// 読む順のある、一つの並び。両隣には今読む本文の読書状態も入れる。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NeighborsView {
    pub kind: OrderKind,
    pub id: LibraryId,
    pub title: String,
    pub position: usize,
    pub total: usize,
    pub previous: Option<NeighborCardView>,
    pub next: Option<NeighborCardView>,
}

/// 次に読む作品の候補の、一つのまとまり。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NextReadsView {
    pub kind: NextReadsKind,
    pub collection: Option<LibraryId>,
    pub title: String,
    pub works: Vec<NextReadView>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NextReadView {
    #[serde(flatten)]
    pub card: NeighborCardView,
    /// いま読んだ作品と共通する、棚で珍しいタグ。
    pub shared_tags: Vec<String>,
}

/// 作品が入っている読む順のある並び（シリーズと、読む順ありのコレクション）ごとの、前後の作品。
/// 並びを丸ごと返さず、位置と両隣だけを返す（長いシリーズでも一往復で済む）。
#[tauri::command]
pub async fn shelf_neighbors(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
) -> Result<Vec<NeighborsView>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let found = library.work_neighbors(work).map_err(|e| e.to_string())?;
        let view =
            |card: Option<WorkCard>| card.map(|card| neighbor_card(&library, &card)).transpose();
        found
            .into_iter()
            .map(|row| {
                Ok(NeighborsView {
                    kind: row.kind,
                    id: row.id,
                    title: row.title,
                    position: row.position,
                    total: row.total,
                    previous: view(row.previous)?,
                    next: view(row.next)?,
                })
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// ホームの「読書中」の一件。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinueReadingView {
    #[serde(flatten)]
    pub card: CardView,
    /// どこまで読んだか。続き物の次の話と、位置を書いた後に本文が変わった作品には無い。
    pub progress: Option<ReadingProgress>,
    /// 読んだ時刻（ミリ秒）。続き物の次の話では、前の話を読み終えた時刻。
    pub read_at: i64,
    /// 読み終えた話の次の話か。
    pub next_episode: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingProgress {
    /// 1 から。
    pub page: u64,
    pub pages: usize,
    /// 作品の全体で読んだ割合（0〜1）。
    pub ratio: f64,
}

/// 今読む本文での位置。別の版の位置と、本文を組めない作品では無い。
fn reading_progress(
    state: &Shelf,
    library: &Library,
    card: &WorkCard,
) -> Result<Option<ReadingProgress>, String> {
    let position = library
        .reading_position(card.id, library.id)
        .map_err(|error| error.to_string())?;
    let scope = scope_of(card, None);
    let Some(location) = position.location.filter(|at| location_scope(at) == scope) else {
        return Ok(None);
    };
    let (crate::library::ReadingLocation::Source { anchor, .. }
    | crate::library::ReadingLocation::Edit { anchor, .. }) = location;
    let crate::library::ReadingAnchor::Page {
        page, ratio_ppm, ..
    } = anchor
    else {
        return Ok(None);
    };
    let pages = match state.document(library, card.id, scope, &card.provider) {
        Ok(document) => document.page_count().max(1),
        Err(error) => {
            log::warn!("読書中の作品のページ数を数えられません: {error}");
            return Ok(None);
        }
    };
    let within = from_ppm(ratio_ppm);
    Ok(Some(ReadingProgress {
        page: page + 1,
        pages,
        ratio: ((page as f64 + within) / pages as f64).min(1.0),
    }))
}

/// 読書中の作品を、最後に読んだ順に。最後に読み終えた作品に、まだ開いていない次の話が
/// あれば、読み終えた時刻の順のところへ入れる。
fn continue_reading(
    state: &Shelf,
    library: &Library,
    limit: usize,
) -> Result<Vec<ContinueReadingView>, String> {
    let text = |error: crate::library::Error| error.to_string();
    let mut found = Vec::new();
    for (work, read_at) in library.recent_reading(library.id, limit).map_err(text)? {
        let card = library.work_card(work).map_err(text)?;
        found.push(ContinueReadingView {
            progress: reading_progress(state, library, &card)?,
            card: CardView::of(&card),
            read_at,
            next_episode: false,
        });
    }
    if let Some((work, read_at)) = library.last_finished(library.id).map_err(text)? {
        let next = library
            .work_neighbors(work)
            .map_err(text)?
            .into_iter()
            .filter_map(|order| order.next)
            .find(|card| card.reading.is_none());
        if let Some(card) = next {
            let place = found
                .iter()
                .position(|row| row.read_at < read_at)
                .unwrap_or(found.len());
            found.insert(
                place,
                ContinueReadingView {
                    card: CardView::of(&card),
                    progress: None,
                    read_at,
                    next_episode: true,
                },
            );
            found.truncate(limit);
        }
    }
    Ok(found)
}

/// ホームの「読書中」。
#[tauri::command]
pub async fn shelf_continue_reading(
    state: State<'_, Arc<Shelf>>,
    limit: usize,
) -> Result<Vec<ContinueReadingView>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        continue_reading(&state, &*state.library()?, limit.min(DOCUMENT_CACHE))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// シリーズ・コレクションの見出しの「続きを読む」。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupReadingView {
    pub total: usize,
    pub finished: usize,
    pub next: Option<GroupNextView>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupNextView {
    #[serde(flatten)]
    pub card: CardView,
    pub progress: Option<ReadingProgress>,
    /// 並びの中の番号（1 から）。
    pub position: usize,
    /// 読書中なら、最後に読んだ時刻（ミリ秒）。
    pub read_at: Option<i64>,
}

/// シリーズ・コレクションの中でどこまで読んだかと、続きに開く作品。
#[tauri::command]
pub async fn shelf_group_reading(
    state: State<'_, Arc<Shelf>>,
    kind: OrderKind,
    group: LibraryId,
) -> Result<GroupReadingView, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let reading = library
            .group_reading(kind, group, library.id)
            .map_err(|e| e.to_string())?;
        let next = reading
            .next
            .map(|next| {
                let card = library.work_card(next.work).map_err(|e| e.to_string())?;
                Ok::<_, String>(GroupNextView {
                    progress: if next.read_at.is_some() {
                        reading_progress(&state, &library, &card)?
                    } else {
                        None
                    },
                    card: CardView::of(&card),
                    position: next.position,
                    read_at: next.read_at,
                })
            })
            .transpose()?;
        Ok(GroupReadingView {
            total: reading.total,
            finished: reading.finished,
            next,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 読み終えたあとに選ぶ候補。読む順のないコレクション・同じ作者・似たタグのまとまりごとに返す。
#[tauri::command]
pub async fn shelf_next_reads(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
) -> Result<Vec<NextReadsView>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        library
            .next_reads(work, library.id)
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|group| {
                Ok(NextReadsView {
                    kind: group.kind,
                    collection: group.collection,
                    title: group.title,
                    works: group
                        .works
                        .into_iter()
                        .map(|found| {
                            Ok(NextReadView {
                                card: neighbor_card(&library, &found.card)?,
                                shared_tags: found.shared_tags,
                            })
                        })
                        .collect::<Result<_, String>>()?,
                })
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 版（省くと今読む本文）の画像・添付。
#[tauri::command]
pub async fn shelf_media(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
    snapshot: Option<LibraryId>,
) -> Result<Vec<MediaView>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let card = library.work_card(work).map_err(|e| e.to_string())?;
        library
            .work_media(work, scope_of(&card, snapshot))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 作品の添付の PDF の1ページを絵にする（「原本を見る」）。`file` はファイルの識別子、
/// `page` は 0 から。作品の版に PDF として載っていないファイルは断る。
/// 控えは持たず、要求のたびに描く。
#[tauri::command]
pub async fn shelf_render_pdf_page(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
    file: String,
    page: usize,
    width: u32,
) -> Result<crate::commands::pdf::PdfPageImage, String> {
    let state = Arc::clone(&state);
    let file = Fingerprint::parse(&file).map_err(|_| "ファイルの識別子が正しくありません")?;
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let content = library
            .work_pdf_attachment(work, file)
            .map_err(|e| e.to_string())?
            .ok_or("この作品の添付の PDF ではありません")?;
        if content.length > crate::pdf::MAX_PDF_BYTES {
            return Err("PDF が大きすぎます".to_string());
        }
        let mut bytes = Vec::with_capacity(content.length as usize);
        library
            .objects
            .export(&content, &mut bytes)
            .map_err(|e| e.to_string())?;
        let rendered = crate::pdf::render_page_bytes(&bytes, page, width)?;
        Ok(rendered.into())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 選んだ保存状態の本文と作品情報・画像・添付を比較する。別作品の保存状態や編集 ID は拒否する。
/// 本文の未取得は null、保存済みの空の本文は空文字。画像は保存時の指紋と棚の URI 用の識別子で返す。
#[tauri::command]
pub async fn shelf_revision_snapshot(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
    snapshot: LibraryId,
) -> Result<crate::library_view::RevisionSnapshotView, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        state
            .library()?
            .work_revision_snapshot(work, snapshot)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 版（省くと現在の版）を作った取得元の応答。なければ None。
#[tauri::command]
pub async fn shelf_original(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
    snapshot: Option<LibraryId>,
) -> Result<Option<String>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let snapshot = match snapshot {
            Some(snapshot) => snapshot,
            None => {
                library
                    .work_card(work)
                    .map_err(|e| e.to_string())?
                    .snapshot_id
            }
        };
        library
            .work_original(work, snapshot)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn entity_kind(kind: &str) -> Result<crate::library::EntityKind, String> {
    match kind {
        "person" => Ok(crate::library::EntityKind::Person),
        "series" => Ok(crate::library::EntityKind::Series),
        _ => Err("作者かシリーズを指定してください".into()),
    }
}

/// 作者・シリーズの画面の頭（取得元の ID から）。棚に無ければ None。
#[tauri::command]
pub async fn shelf_entity(
    state: State<'_, Arc<Shelf>>,
    kind: String,
    provider: String,
    key: String,
) -> Result<Option<EntityHead>, String> {
    let state = Arc::clone(&state);
    let kind = entity_kind(&kind)?;
    tauri::async_runtime::spawn_blocking(move || {
        state
            .library()?
            .entity_head(kind, &provider, &key)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 検索欄の候補（`search_suggest` の形）。題の候補の `sourceKey` は棚の作品の ID。
#[tauri::command]
pub async fn shelf_search_suggest(
    state: State<'_, Arc<Shelf>>,
    text: String,
    limit: Option<i64>,
) -> Result<crate::models::SearchSuggestResult, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let items = state
            .library()?
            .search_suggestions(&text, limit.unwrap_or(12), &state.suggestions)
            .map_err(|e| e.to_string())?;
        Ok(crate::models::SearchSuggestResult { items })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 作者・シリーズの作品に付いた取得元のタグと数。
#[tauri::command]
pub async fn shelf_entity_tags(
    state: State<'_, Arc<Shelf>>,
    kind: String,
    entity: LibraryId,
    limit: usize,
) -> Result<Vec<TagCount>, String> {
    let state = Arc::clone(&state);
    let kind = entity_kind(&kind)?;
    tauri::async_runtime::spawn_blocking(move || {
        state
            .library()?
            .entity_tags(kind, entity, limit)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 作者の作品が属するシリーズの一ページ。`order` は `asc`・`desc`（省くと鍵ごとの既定）。
#[tauri::command]
pub async fn shelf_person_series(
    state: State<'_, Arc<Shelf>>,
    person: LibraryId,
    query: Option<String>,
    sort: Option<MobileEntitySort>,
    order: Option<String>,
    offset: Option<usize>,
    limit: usize,
) -> Result<SeriesFacetPage, String> {
    let state = Arc::clone(&state);
    let sort = sort.unwrap_or(MobileEntitySort::Published);
    let ascending = match order.as_deref() {
        Some("asc") => true,
        Some("desc") => false,
        _ => sort.ascending_by_default(),
    };
    let query = query.unwrap_or_default().trim().to_owned();
    if query.chars().count() > MAX_QUERY_CHARS {
        return Err(format!("絞り込みの語は {MAX_QUERY_CHARS} 文字までです"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        state
            .library()?
            .person_series(person, &query, sort, ascending, offset.unwrap_or(0), limit)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 作者・シリーズの今の版を作った取得元の応答（画面の「保存データ」の欄）。なければ None。
#[tauri::command]
pub async fn shelf_entity_original(
    state: State<'_, Arc<Shelf>>,
    entity: LibraryId,
    snapshot: LibraryId,
) -> Result<Option<String>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        state
            .library()?
            .entity_profile(entity, snapshot)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 取得元のシリーズの指名（ライブラリの絞り込みの `seriesSource`・`seriesKey`）。取得元の
/// ない指名は、検索語の `series:キー` と同じく、どの取得元のキーか題に当たるシリーズを指す。
#[derive(serde::Deserialize)]
pub struct SeriesKey {
    pub provider: Option<String>,
    pub key: String,
}

/// ライブラリの「作者・クリエイター」「シリーズ」タブの一ページ。`filter` は
/// 作品の一覧と同じ絞り込みで、当てはまる作品を持つものだけを、その作品の数で出す。`order` は
/// `asc`・`desc`（省くと鍵ごとの既定）、`sort` を省くと作品の多い順。
#[tauri::command]
// IPC の絞り込みとページ指定は、呼び出し側が送る既存のキーを保つ。
#[allow(clippy::too_many_arguments)]
pub async fn shelf_entities(
    state: State<'_, Arc<Shelf>>,
    kind: String,
    query: Option<String>,
    mut filter: WorkFilter,
    series: Option<SeriesKey>,
    scope: Option<EntityScope>,
    sort: Option<MobileEntitySort>,
    order: Option<String>,
    offset: Option<usize>,
    limit: usize,
) -> Result<EntityListPage, String> {
    let state = Arc::clone(&state);
    let kind = entity_kind(&kind)?;
    let sort = sort.unwrap_or(MobileEntitySort::WorkCount);
    let ascending = match order.as_deref() {
        Some("asc") => true,
        Some("desc") => false,
        _ => sort.ascending_by_default(),
    };
    let query = query.unwrap_or_default().trim().to_owned();
    if query.chars().count() > MAX_QUERY_CHARS {
        return Err(format!("絞り込みの語は {MAX_QUERY_CHARS} 文字までです"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        if let Some(series) = series {
            // 検索語の `series:` と同じ関数で引く。見つからなければ作品はなく、一つに決まらな
            // ければ、どれかに入っている作品に絞る。
            let parts = crate::library_search::QueryParts {
                series: vec![match series.provider {
                    Some(provider) => crate::library_search::SeriesRef::Key {
                        provider,
                        key: series.key,
                    },
                    None => crate::library_search::SeriesRef::KeyOrTitle(series.key),
                }],
                ..Default::default()
            };
            library
                .apply_query_parts(&parts, &mut filter)
                .map_err(|e| e.to_string())?;
        }
        let scope = scope.unwrap_or_default();
        let generation = library.catalogue_generation().map_err(|e| e.to_string())?;
        let key = format!("{kind:?}\u{1f}{query}\u{1f}{filter:?}\u{1f}{scope:?}");
        let cached = state
            .entity_rows
            .lock()
            .map_err(|e| e.to_string())?
            .iter()
            .find(|(k, g, _)| *k == key && *g == generation)
            .map(|(_, _, rows)| Arc::clone(rows));
        let rows = match cached {
            Some(rows) => rows,
            None => {
                let rows = Arc::new(
                    library
                        .entity_rows(kind, &query, &filter, scope)
                        .map_err(|e| e.to_string())?,
                );
                let mut cache = state.entity_rows.lock().map_err(|e| e.to_string())?;
                cache.retain(|(k, _, _)| *k != key);
                cache.push_front((key, generation, Arc::clone(&rows)));
                cache.truncate(ENTITY_ROWS_CACHE);
                rows
            }
        };
        library
            .entity_page(&rows, kind, sort, ascending, offset.unwrap_or(0), limit)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 作者・シリーズの作品を一つでも含むコレクション（作者・シリーズの画面のコレクションの欄）。
#[tauri::command]
pub async fn shelf_entity_collections(
    state: State<'_, Arc<Shelf>>,
    kind: String,
    entity: LibraryId,
) -> Result<Vec<CollectionSummary>, String> {
    let state = Arc::clone(&state);
    let kind = entity_kind(&kind)?;
    tauri::async_runtime::spawn_blocking(move || {
        state
            .library()?
            .entity_collections(kind, entity)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 作品の入ったコレクション（作品の画面の「コレクションに追加」で、入っているものに印を付ける）。
#[tauri::command]
pub async fn shelf_work_collections(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
) -> Result<Vec<CollectionSummary>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        state
            .library()?
            .work_collections(work)
            .map(|found| found.into_iter().map(|(summary, _)| summary).collect())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// ライブラリの「コレクション」タブの一覧（更新の新しい順。並べ替えと絞り込みは画面が持つ）。
#[tauri::command]
pub async fn shelf_collections(
    state: State<'_, Arc<Shelf>>,
) -> Result<Vec<CollectionSummary>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        state
            .library()?
            .list_collections()
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// コレクションの画面の中身。回の作品は一覧と同じ形（表紙の識別子つき）。
#[derive(Serialize)]
pub struct CollectionView {
    #[serde(flatten)]
    pub summary: CollectionSummary,
    pub members: Vec<CollectionMemberView>,
}

#[derive(Serialize)]
pub struct CollectionMemberView {
    #[serde(flatten)]
    pub member: crate::library_collections::CollectionMember,
    pub work: Option<CardView>,
    pub editions: Vec<CardView>,
}

/// コレクションの画面。`id` は棚のコレクションの ID。
#[tauri::command]
pub async fn shelf_collection(
    state: State<'_, Arc<Shelf>>,
    id: String,
) -> Result<CollectionView, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let target = collection_target(&id)?;
        collection_view(&library, target)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 画面の ID（棚の UUID）からコレクションを引く。
pub(crate) fn collection_target(id: &str) -> Result<LibraryId, String> {
    id.parse::<LibraryId>()
        .map_err(|_| "コレクションが見つかりません".to_string())
}

fn collection_view(library: &Library, target: LibraryId) -> Result<CollectionView, String> {
    let detail = library
        .collection_detail(target)
        .map_err(|error| match error {
            crate::library::Error::ResourceUnavailable => {
                "コレクションが見つかりません".to_string()
            }
            other => other.to_string(),
        })?;
    let mut members = Vec::with_capacity(detail.members.len());
    for mut member in detail.members {
        let work = member.work.take().map(|card| CardView::of(&card));
        let editions = std::mem::take(&mut member.editions)
            .iter()
            .map(CardView::of)
            .collect::<Vec<_>>();
        members.push(CollectionMemberView {
            member,
            work,
            editions,
        });
    }
    Ok(CollectionView {
        summary: detail.summary,
        members,
    })
}

/// 画面が作品を指す鍵（取得元と取得元の ID）。棚に無い回も指せる。
#[derive(serde::Deserialize)]
pub struct WorkKeyInput {
    pub source: String,
    #[serde(rename = "sourceId")]
    pub source_id: String,
}

/// 画面からのコレクションの一回の編集。作品は鍵で指す（`CollectionEdit` の作品の ID に読み替える）。
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CollectionChangeInput {
    Create {
        title: String,
        description: Option<String>,
        ordered: bool,
        works: Vec<WorkKeyInput>,
    },
    Describe {
        title: String,
        description: Option<String>,
        ordered: bool,
        name_source: Option<String>,
    },
    /// `cover_image` は表紙に選んだ画像ファイルの識別子（取り込んだもの）。渡したとおりに書く。
    Look {
        cover_work: Option<WorkKeyInput>,
        cover_mode: Option<String>,
        #[serde(default)]
        cover_image: Option<String>,
        cover_selection: Option<LibraryId>,
    },
    Add {
        works: Vec<WorkKeyInput>,
    },
    Remove {
        works: Vec<WorkKeyInput>,
    },
    Reorder {
        works: Vec<WorkKeyInput>,
    },
    Sort {
        by: crate::library_collection_edit::CollectionOrder,
    },
    Delete,
}

fn collection_change(
    library: &Library,
    change: CollectionChangeInput,
) -> Result<crate::library_collection_edit::CollectionEdit, String> {
    use crate::library_collection_edit::CollectionEdit;
    let one = |key: WorkKeyInput| -> Result<LibraryId, String> {
        library
            .work_by_key(&key.source, &key.source_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "ライブラリに無い作品です".to_string())
    };
    let all = |keys: Vec<WorkKeyInput>| keys.into_iter().map(one).collect::<Result<Vec<_>, _>>();
    Ok(match change {
        CollectionChangeInput::Create {
            title,
            description,
            ordered,
            works,
        } => CollectionEdit::Create {
            title,
            description,
            ordered,
            works: all(works)?,
        },
        CollectionChangeInput::Describe {
            title,
            description,
            ordered,
            name_source,
        } => CollectionEdit::Describe {
            title,
            description,
            ordered,
            name_source,
        },
        CollectionChangeInput::Look {
            cover_work,
            cover_mode,
            cover_image,
            cover_selection,
        } => CollectionEdit::Look {
            cover_work: cover_work.map(one).transpose()?,
            cover_mode,
            cover_selection,
            cover_image: Some(
                cover_image
                    .map(|file| crate::library::Fingerprint::parse(&file))
                    .transpose()
                    .map_err(|e| e.to_string())?,
            ),
        },
        CollectionChangeInput::Add { works } => CollectionEdit::Add { works: all(works)? },
        CollectionChangeInput::Remove { works } => CollectionEdit::Remove { works: all(works)? },
        CollectionChangeInput::Reorder { works } => CollectionEdit::Reorder { works: all(works)? },
        CollectionChangeInput::Sort { by } => CollectionEdit::Sort { by },
        CollectionChangeInput::Delete => CollectionEdit::Delete,
    })
}

/// コレクションを一回編集する。作るときは `id` に画面が作った新しい ID を
/// 渡す。編集した後の中身を返す（消したときは None）。
#[tauri::command]
pub async fn shelf_edit_collection(
    state: State<'_, Arc<Shelf>>,
    request: LibraryId,
    id: String,
    change: CollectionChangeInput,
) -> Result<Option<CollectionView>, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let target = collection_target(&id)?;
        let change = collection_change(&library, change)?;
        let deleting = matches!(
            change,
            crate::library_collection_edit::CollectionEdit::Delete
        );
        library
            .edit_collection(request, target, change)
            .map_err(|error| match error {
                crate::library::Error::ResourceUnavailable => {
                    "コレクションが見つかりません".to_string()
                }
                other => other.to_string(),
            })?;
        state.forget_derived();
        if deleting {
            return Ok(None);
        }
        collection_view(&library, target).map(Some)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 作品の編集画面を開く（下書き、反映中の版、今の版の本文の順）。
#[tauri::command]
pub async fn shelf_editor(
    state: State<'_, Arc<Shelf>>,
    work: String,
) -> Result<crate::library_work_edit::EditorView, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        library
            .editor_view(parse_id(&work)?)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 取得元の版の本文を、編集画面の段で返す（版を渡さなければ今の版）。
#[tauri::command]
pub async fn shelf_editor_source(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
    snapshot: Option<LibraryId>,
) -> Result<crate::library_work_edit::EditorSourceView, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        state
            .library()?
            .editor_source(work, snapshot)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 編集した後の後始末。一覧の集計を捨て、本文の検索の索引を追いつかせる。
fn after_edit(state: &Shelf, library: &Arc<Library>, work: LibraryId) {
    state.forget_derived();
    if let Err(error) = library.audit_pixiv_edit_images(work) {
        log::warn!("編集した作品の取得状態を見直せません: {error}");
    }
    if let Err(error) = library.sync_search_index(&mut |_, _| {}) {
        log::error!("編集を検索の索引へ反映できません: {error}");
    }
    super::library_health::schedule_semantic_sync(Arc::clone(library));
}

/// 作品の編集のようす（下書き・反映中の版・以前の編集版）。
#[tauri::command]
pub async fn shelf_edit_history(
    state: State<'_, Arc<Shelf>>,
    work: String,
) -> Result<crate::library_work_edit::EditHistory, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        library
            .edit_history(parse_id(&work)?)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 編集版と、その基準にした版の本文（作品の画面の「履歴」）。
#[tauri::command]
pub async fn shelf_compare_edit(
    state: State<'_, Arc<Shelf>>,
    work: LibraryId,
    edit: LibraryId,
) -> Result<crate::library_work_edit::EditComparison, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        state
            .library()?
            .compare_edit(work, edit)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 編集画面の段を下書きに保存する（`publish` なら続けて反映する）。
#[tauri::command]
pub async fn shelf_save_editor(
    state: State<'_, Arc<Shelf>>,
    request: String,
    work: String,
    save: crate::library_work_edit::EditorSave,
) -> Result<crate::library::EditState, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let publish = save.publish;
        let work = parse_id(&work)?;
        let result = library
            .save_editor(parse_id(&request)?, work, save)
            .map_err(|e| e.to_string())?;
        if publish {
            after_edit(&state, &library, work);
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 編集の指し先を変える（下書きを捨てる・反映をやめる）。
#[tauri::command]
pub async fn shelf_edit_pointer(
    state: State<'_, Arc<Shelf>>,
    request: String,
    work: String,
    expected: i64,
    change: crate::library::EditPointerChange,
) -> Result<crate::library::EditState, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let work = parse_id(&work)?;
        let changed = library
            .change_edit_pointers(parse_id(&request)?, work, library.id, expected, change)
            .map_err(|e| e.to_string())?;
        // 反映中の版が変わるときだけ、一覧の集計と本文の検索を追いつかせる。
        if matches!(
            change,
            crate::library::EditPointerChange::Publish
                | crate::library::EditPointerChange::Unpublish
                | crate::library::EditPointerChange::Restore { .. }
        ) {
            after_edit(&state, &library, work);
        }
        Ok(changed)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 編集に使う画像を棚へ取り込む。`id` は 0 で返し、画面が番号を付ける。
#[tauri::command]
pub async fn shelf_import_edit_image(
    state: State<'_, Arc<Shelf>>,
    path: String,
) -> Result<crate::library_work_edit::EditorMedia, String> {
    let state = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let library = state.library()?;
        let path = std::path::PathBuf::from(path);
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("image")
            .to_string();
        let mime = match path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("png") => Some("image/png"),
            Some("jpg" | "jpeg") => Some("image/jpeg"),
            Some("webp") => Some("image/webp"),
            Some("gif") => Some("image/gif"),
            Some("avif") => Some("image/avif"),
            _ => return Err("画像（png・jpg・webp・gif・avif）を選んでください".to_string()),
        };
        let (file, selection) = library
            .store_pending_image(&crate::library::CaptureSource::File(path))
            .map_err(|e| e.to_string())?;
        Ok(crate::library_work_edit::EditorMedia {
            id: 0,
            file: file.id.to_string(),
            name,
            mime_type: mime.map(str::to_owned),
            selection: Some(selection),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
#[path = "shelf_tests.rs"]
mod tests;
