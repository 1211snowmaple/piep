//! 棚への保存。取り寄せた応答を、取得元の形のまま棚へ入れる。
//!
//! 版を増やすかどうかは棚が決める（応答から作った項目・本文・画像と添付を今の版と比べる）。
//! ここで決めるのは、画像と添付を落とし直さなくてよいか（応答の中身が今の版の原本と同じで、
//! 取得元の画像・添付が今の版に全部ある）だけ。同じ作品でも、未作成のプロフィールの控えは補う。

use super::{
    classify_fetched_response, collect_assets_recursive, comparison::same_content, work_save_mutex,
    FetchOutcome, FANBOX_EMPTY_RESPONSE, SAVED_WORK_PROTECTED,
};
use crate::commands::shelf::Shelf;
use crate::downloader::asset_downloader::{
    download_and_link_assets, extract_download_targets, fanbox_former_file_names, DownloadTargets,
};
use crate::fetch_workdirs::WorkDir;
use crate::library::{
    asset_reference, CaptureResult, EntityKind, Library, LibraryId, ReimportBase,
    ResourceReference, ResourceScope, StagedAsset, WorkSave,
};
use serde_json::value::{to_raw_value, RawValue};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[path = "downloader_assets.rs"]
mod repairs;

/// 棚へ保存した結果。
#[derive(Clone, Debug)]
pub struct ShelfSaved {
    pub work: LibraryId,
    pub title: String,
    pub text_length: i64,
    /// 版の番号（1 から）。
    pub version: i64,
    /// この保存で版が増えたか。
    pub revised: bool,
    /// 初めて棚へ入ったか。
    pub created: bool,
    /// pixiv の本文が指す挿絵のうち、手元に無いもの（閲覧できない・取得できなかった）。
    pub missing_references: Vec<String>,
}

pub(super) enum ShelfSaveError {
    Superseded,
    Failed(String),
}

impl ShelfSaveError {
    /// 画面やジョブへ返す文言。基準の版が変わったときも、そうと分かる文言にする。
    pub(super) fn into_message(self) -> String {
        match self {
            Self::Superseded => crate::library::Error::Superseded.to_string(),
            Self::Failed(error) => error,
        }
    }
}

impl From<String> for ShelfSaveError {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

impl From<crate::library::Error> for ShelfSaveError {
    fn from(error: crate::library::Error) -> Self {
        match error {
            crate::library::Error::Superseded => Self::Superseded,
            error => Self::Failed(error.to_string()),
        }
    }
}

pub(in crate::commands) const JOB_ACQUISITION_REQUEST: &str = "acquisitionRequest";
pub(in crate::commands) const JOB_ACQUISITION_RETRY: &str = "acquisitionRetryRequired";

pub(super) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

fn slot_of(reference: &ResourceReference) -> Option<&str> {
    match reference {
        ResourceReference::Media { slot } | ResourceReference::File { slot } => Some(slot),
        _ => None,
    }
}

/// 本文が指す挿絵のうち、手元にないもの。取得元の「閲覧できません」の画像は数えない。
fn missing_references<'a>(
    data: &Value,
    source: &str,
    present: impl IntoIterator<Item = (&'a str, Option<&'a str>)>,
) -> Vec<String> {
    if source != "pixiv" {
        return Vec::new();
    }
    let names = present
        .into_iter()
        .filter(|(_, url)| !url.is_some_and(crate::source_assets::is_pixiv_placeholder_image))
        .map(|(name, _)| name.to_owned());
    crate::analysis::pixiv_missing_references_for_filenames(data, names)
}

pub(in crate::commands) async fn references_left_by_edit(
    library: Arc<Library>,
    work: LibraryId,
    snapshot: LibraryId,
    missing: Vec<String>,
) -> Vec<String> {
    if missing.is_empty() {
        return missing;
    }
    let original = missing.clone();
    match blocking(move || {
        library
            .pixiv_references_left_by_active_edit(work, snapshot, missing)
            .map_err(|e| e.to_string())
    })
    .await
    {
        Ok(missing) => missing,
        Err(error) => {
            // 原本の保存は済んでいる。編集を確認できなければ不足を残し、完了へ読み替えない。
            log::warn!("編集で挿絵の欠けが埋まったか確認できません: {error}");
            original
        }
    }
}

/// 応答の中身が今の版の原本と同じで、取得元の画像・添付が今の版に全部あるか。棚から外した作品は
/// 保存し直して戻すので、同じとは見なさない。
#[cfg(test)]
pub(in crate::commands) fn unchanged_on_shelf(
    library: &Library,
    work: LibraryId,
    data: &Value,
    source: &str,
) -> Result<bool, String> {
    let Ok(targets) = extract_download_targets(data, source == "fanbox") else {
        return Ok(false);
    };
    skip_save_on_shelf(library, work, data, source, &targets, false)
}

fn active_snapshot(library: &Library, work: LibraryId) -> Result<Option<LibraryId>, String> {
    let fail = |error: crate::library::Error| error.to_string();
    if library
        .library_item_generation(work)
        .map_err(fail)?
        .is_none()
    {
        return Ok(None);
    }
    library.current_snapshot(work).map(Some).map_err(fail)
}

/// 一覧と作品詳細の省略判定では、照合した版で必要な資産がそろっているかを確かめる。
pub(in crate::commands) fn assets_ready_for_shortcut(
    library: &Library,
    work: LibraryId,
    snapshot: LibraryId,
    original: &Value,
    source: &str,
) -> Result<bool, String> {
    if active_snapshot(library, work)? != Some(snapshot) {
        return Ok(false);
    }
    let Ok(targets) = extract_download_targets(original, source == "fanbox") else {
        return Ok(false);
    };
    assets_complete(library, work, snapshot, original, source, &targets, false)
}

fn skip_save_on_shelf(
    library: &Library,
    work: LibraryId,
    data: &Value,
    source: &str,
    targets: &DownloadTargets,
    for_save: bool,
) -> Result<bool, String> {
    let fail = |e: crate::library::Error| e.to_string();
    let Some(snapshot) = active_snapshot(library, work)? else {
        return Ok(false);
    };
    let Some(previous) = library.work_original(work, snapshot).map_err(fail)? else {
        return Ok(false);
    };
    let Ok(previous) = serde_json::from_str::<Value>(&previous) else {
        return Ok(false);
    };
    if (source == "pixiv"
        && crate::library::masked_pixiv_metadata(&previous)
            != crate::library::masked_pixiv_metadata(data))
        || !same_content(&previous, data, source, Some(targets))?
    {
        return Ok(false);
    }
    assets_complete(library, work, snapshot, data, source, targets, for_save)
}

fn assets_complete(
    library: &Library,
    work: LibraryId,
    snapshot: LibraryId,
    data: &Value,
    source: &str,
    targets: &DownloadTargets,
    for_save: bool,
) -> Result<bool, String> {
    let fail = |error: crate::library::Error| error.to_string();
    let resources = library
        .resource_manifest(work, ResourceScope::Snapshot(snapshot))
        .map_err(fail)?
        .resources;
    // 台帳の参照だけで「ある」としない。実体を失った棚は、同じ応答でも保存し直す。
    for info in &resources {
        if matches!(info.reference, ResourceReference::Original { .. }) {
            continue;
        }
        if let Some(file) = &info.file {
            let file = library.file(file.id).map_err(fail)?;
            if for_save
                && matches!(
                    info.reference,
                    ResourceReference::Media { .. } | ResourceReference::File { .. }
                )
            {
                // 一覧の確認では存在を見て、保存を省くときは復元できることまで確かめる。
                if !library.verify_reusable_asset(&file).map_err(fail)? {
                    return Ok(false);
                }
                continue;
            }
            for chunk in file.chunks {
                if !library
                    .objects
                    .has_object(chunk.id)
                    .map_err(|e| e.to_string())?
                {
                    return Ok(false);
                }
            }
        }
    }
    let held: HashSet<String> = resources
        .iter()
        .filter(|info| info.file.is_some())
        .filter_map(|info| slot_of(&info.reference).map(str::to_owned))
        .collect();
    let targets = targets.downloads();
    // 以前の保存名（FANBOX の添付に取得元の ID を付ける前）で持っている版も、同じ添付を持つ。
    let former = if source == "fanbox" {
        fanbox_former_file_names(data)
    } else {
        HashMap::new()
    };
    let mut complete = true;
    for target in targets {
        let role = target.role();
        let mut names = vec![target.filename.as_str()];
        if role == "file" {
            names.extend(former.get(&target.filename).map(String::as_str));
        }
        let mut held_here = false;
        for name in names {
            let reference = asset_reference(role, name).map_err(fail)?;
            held_here |= slot_of(&reference).is_some_and(|slot| held.contains(slot));
        }
        if !held_here {
            complete = false;
        }
    }
    if complete {
        return Ok(true);
    }
    if source == "fanbox" && for_save {
        let urls = targets.iter().map(|t| t.url.clone()).collect::<Vec<_>>();
        let exhausted = library
            .asset_repair_plan(work, snapshot, &urls)
            .map_err(fail)?
            .attempts
            >= crate::advanced_settings::repair_attempts();
        if exhausted {
            for info in &resources {
                if matches!(
                    info.reference,
                    ResourceReference::Media { .. } | ResourceReference::File { .. }
                ) {
                    continue;
                }
                if let Some(file) = &info.file {
                    library
                        .objects
                        .verify(&library.file(file.id).map_err(fail)?)
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        return Ok(exhausted);
    }
    Ok(false)
}

/// 落とした画像・添付を、保存の入力へ。取得元の URL は応答の指定から引く。
fn staged_from(dir: &Path, targets: &DownloadTargets) -> Result<Vec<StagedAsset>, String> {
    match std::fs::symlink_metadata(dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
        Ok(metadata) if super::asset_path_is_link(&metadata) || !metadata.is_dir() => {
            return Err("画像と添付の場所は通常のフォルダーである必要があります".into());
        }
        Ok(_) => {}
    }
    let origins: HashMap<_, _> = targets
        .downloads()
        .iter()
        .map(|t| ((t.role(), t.filename.as_str()), t.url.as_str()))
        .collect();
    let (mut entries, mut size, mut cover) = (Vec::new(), 0i64, None);
    collect_assets_recursive(dir, &mut entries, &mut size, &mut cover, 0)?;
    // 棚の枠の順は名前で決まる。読み取りの順（ファイルシステム任せ）に左右されないよう並べる。
    entries.sort_by(|a, b| (&a.asset_type, &a.filename).cmp(&(&b.asset_type, &b.filename)));
    Ok(entries
        .into_iter()
        .map(|asset| StagedAsset {
            url: origins
                .get(&(asset.asset_type.as_str(), asset.filename.as_str()))
                .map(|&url| url.to_owned()),
            role: asset.asset_type,
            name: asset.filename,
            path: PathBuf::from(asset.local_path),
            mime_type: asset.mime_type,
        })
        .collect())
}

/// 保存フォルダーの一つの版の応答を、取得の入力として記録する形にする。再取り込みは、
/// どの版まで入ったかをこの形の指紋で照らし合わせる。
pub(crate) fn folder_input(data: &Value) -> Result<Vec<u8>, String> {
    serde_json::to_vec_pretty(data).map_err(|e| e.to_string())
}

/// 保存フォルダーの一つの版（応答の JSON と `data_assets/`）を、取り寄せずに棚へ保存する。
/// 保存フォルダーの再取り込みに使う。画像・添付はフォルダーにあるものだけを使う。
pub(crate) async fn save_folder_to_shelf(
    library: Arc<Library>,
    data: Value,
    source: String,
    key: String,
    assets: PathBuf,
    request: LibraryId,
    base: Option<ReimportBase>,
) -> Result<CaptureResult, String> {
    let work_lock = work_save_mutex(&source, &key);
    let _work_guard = work_lock.lock().await;
    if classify_fetched_response(&data, &source) != FetchOutcome::Material {
        return Err("本文も挿絵もありません".into());
    }
    blocking(move || {
        let targets = extract_download_targets(&data, source == "fanbox")?;
        library
            .begin_folder_reimport(request, &source, &key, base)
            .map_err(|e| e.to_string())?;
        let saved = (|| {
            let input = folder_input(&data)?;
            library
                .record_acquisition_payload(
                    request,
                    crate::library::REIMPORT_INPUT,
                    &crate::library::CaptureSource::Bytes(input),
                )
                .map_err(|e| e.to_string())?;
            let assets = staged_from(&assets, &targets)?;
            let observation = (source == "fanbox").then(|| repairs::observation(&targets, &assets));
            let save = WorkSave {
                request,
                provider: &source,
                key: &key,
                route: "reimport",
                data: &data,
                assets,
            };
            library
                .save_readable_work(save, observation)
                .map_err(|e| e.to_string())
        })();
        match saved {
            Ok(saved) => Ok(saved),
            Err(error) => {
                // 棚へ渡す前に止まった取得を閉じる（渡した後なら棚が閉じていて、これは何もしない）。
                let _ = library.cancel_acquisition(request);
                Err(error)
            }
        }
    })
    .await
}

/// 保存を確定した作品の後の処理。取り寄せた保存も保存フォルダーの再取り込みも、ここを通す。
/// 検索の索引は一度だけ同期し、まとまりの提案が使う本文リンクを各作品の保存した版から取り直し、
/// 意味検索の同期を予約する。どれも失敗しても保存は取り消さない（記録だけする）。
pub(crate) fn after_saves(library: Arc<Library>, works: &[LibraryId]) {
    if works.is_empty() {
        return;
    }
    if let Err(error) = library.sync_search_index(&mut |_, _| {}) {
        log::error!("保存した作品を検索の索引へ入れられません: {error}");
    }
    for &work in works {
        if let Err(error) = library.refresh_shelf_work_links(work) {
            log::warn!("保存した作品の本文リンクを取れません: {error}");
        }
    }
    crate::commands::library_health::schedule_semantic_sync(library);
}

/// 取り寄せた応答を棚へ保存する。
#[cfg(test)]
pub(super) async fn save_to_shelf(
    shelf: Arc<Shelf>,
    library: Arc<Library>,
    data: Value,
    source: String,
    source_id: String,
    cookie: Option<String>,
    user_agent: Option<String>,
) -> Result<ShelfSaved, String> {
    let work_root = library.root().with_file_name("fetch-workdirs");
    save_to_shelf_as(
        &work_root,
        shelf,
        library,
        FetchedWork {
            data,
            source,
            source_id,
        },
        cookie,
        user_agent,
        SaveAttempt::Direct,
    )
    .await
    .map_err(ShelfSaveError::into_message)
}

/// 保存済みの応答（pixiv・FANBOX）に原寸の在り処を足したものを、保存し直す（縮小版の画像の取り直し）。
///
/// 手元の版と同じ応答でも保存する（表紙の枠は名前によらず一つなので、普段の保存は「持っている」と
/// みて何もしない）。URL が変わらない画像・添付は棚から戻し、原寸に変わった画像だけを取りに行く。
/// 棚は画質の違いを版の違いとして扱わないので、版は増えない。
/// 応答を読んだときの保存版が現在版でなくなった場合は `None` を返す。
pub(crate) async fn save_originals_to_shelf(
    work_root: &Path,
    shelf: Arc<Shelf>,
    library: Arc<Library>,
    data: Value,
    source: String,
    source_id: String,
    base_snapshot: LibraryId,
) -> Result<Option<ShelfSaved>, String> {
    match save_to_shelf_as(
        work_root,
        shelf,
        library,
        FetchedWork {
            data,
            source,
            source_id,
        },
        None,
        None,
        SaveAttempt::UpgradeImages(base_snapshot),
    )
    .await
    {
        Ok(saved) => Ok(Some(saved)),
        Err(ShelfSaveError::Superseded) => Ok(None),
        Err(ShelfSaveError::Failed(error)) => Err(error),
    }
}

pub(super) struct FetchedWork {
    pub(super) data: Value,
    pub(super) source: String,
    pub(super) source_id: String,
}

pub(super) enum SaveAttempt<'a> {
    #[cfg(test)]
    Direct,
    Job(&'a crate::AppState, &'a crate::models::UpdateJobItem),
    UpgradeImages(LibraryId),
}

pub(super) async fn save_to_shelf_as(
    work_root: &Path,
    shelf: Arc<Shelf>,
    library: Arc<Library>,
    work: FetchedWork,
    cookie: Option<String>,
    user_agent: Option<String>,
    attempt: SaveAttempt<'_>,
) -> Result<ShelfSaved, ShelfSaveError> {
    let FetchedWork {
        mut data,
        source,
        source_id,
    } = work;
    let (base_snapshot, job) = match attempt {
        #[cfg(test)]
        SaveAttempt::Direct => (None, None),
        SaveAttempt::Job(state, item) => (None, Some((state, item))),
        SaveAttempt::UpgradeImages(snapshot) => (Some(snapshot), None),
    };
    let upgrade_images = base_snapshot.is_some();
    let work_lock = work_save_mutex(&source, &source_id);
    let _work_guard = work_lock.lock().await;
    let outcome = classify_fetched_response(&data, &source);
    // 一覧や関係で識別だけ先にできた作品（版が無い）は、初めての保存として扱う。
    let existing = {
        let (library, source, key) = (Arc::clone(&library), source.clone(), source_id.clone());
        blocking(move || {
            library
                .saved_work_by_key(&source, &key)
                .map_err(|e| e.to_string())
        })
        .await?
    };
    // 原寸化の入力は棚の基準版そのもの。表紙と説明だけの版も、読む形を作らず表紙を補える。
    let cover_only_upgrade = match (upgrade_images, outcome) {
        (_, FetchOutcome::Material) => false,
        (true, FetchOutcome::Restricted { has_material, .. }) => !has_material,
        (true, FetchOutcome::Empty) => true,
        (false, FetchOutcome::Restricted { reason, .. }) if source == "fanbox" => {
            return Err(reason.into());
        }
        (false, FetchOutcome::Empty) if source == "fanbox" => {
            return Err(FANBOX_EMPTY_RESPONSE.to_string().into());
        }
        (false, _) => {
            let message = if existing.is_some() {
                SAVED_WORK_PROTECTED
            } else {
                "この作品の本文を取得できませんでした。閲覧制限がかかっている可能性があります"
            };
            return Err(message.to_string().into());
        }
    };
    let card = |library: Arc<Library>, work: LibraryId| async move {
        blocking(move || library.work_card(work).map_err(|e| e.to_string())).await
    };
    let is_fanbox = source == "fanbox";
    let mut reader_only = false;
    let candidate = existing.filter(|_| !upgrade_images).and_then(|work| {
        extract_download_targets(&data, is_fanbox)
            .ok()
            .map(|targets| (work, Arc::new(targets)))
    });
    if let Some((work, targets)) = candidate {
        let plan = {
            let (library, data, source) = (Arc::clone(&library), data.clone(), source.clone());
            let targets = Arc::clone(&targets);
            blocking(move || repairs::save_plan(&library, work, &data, &source, &targets)).await?
        };
        let unchanged = match plan {
            repairs::SavePlan::Unchanged => true,
            repairs::SavePlan::Save => false,
            repairs::SavePlan::ReaderOnly(previous) => {
                data = previous;
                reader_only = true;
                false
            }
        };
        if unchanged {
            if super::shelf_profiles::save(work_root, Arc::clone(&library), &source, &data).await {
                shelf.forget_derived();
            }
            let card = card(Arc::clone(&library), work).await?;
            let missing = missing_references(
                &data,
                &source,
                targets
                    .downloads()
                    .iter()
                    .filter(|t| t.sub_folder == "illustrations")
                    .map(|t| (t.filename.as_str(), Some(t.url.as_str()))),
            );
            let missing = if source == "pixiv" {
                references_left_by_edit(Arc::clone(&library), work, card.snapshot_id, missing).await
            } else {
                missing
            };
            return Ok(ShelfSaved {
                work,
                title: card.title,
                text_length: card.text_length as i64,
                version: card.version_number as i64,
                revised: false,
                created: false,
                missing_references: missing,
            });
        }
    }

    // 原寸は、実際に保存すると決まったここで探す。
    if matches!(source.as_str(), "pixiv" | "fanbox") && !reader_only && !upgrade_images {
        use crate::downloader::pixiv_originals as originals;
        // 棚がもう原寸を持っている表紙（同じシリーズの表紙）は、画像サーバーに確かめない。
        let filled = {
            let (library, filled, provider) = (Arc::clone(&library), data.clone(), source.clone());
            blocking(move || {
                let mut filled = filled;
                originals::fill_cover_original_from_shelf(&library, &mut filled, &provider)
                    .map(|_| filled)
            })
            .await
        };
        match filled {
            Ok(filled) => data = filled,
            Err(error) => log::warn!("棚の原寸の表紙を確かめられません: {error}"),
        }
        match originals::cdn_client() {
            Ok(client) if source == "pixiv" => {
                originals::add_original_urls(&client, &mut data).await
            }
            Ok(client) => originals::add_fanbox_original_cover(&client, &mut data).await,
            Err(error) => log::warn!("原寸の画像を探さずに保存します: {error}"),
        }
    }
    let targets = extract_download_targets(&data, is_fanbox).map(Arc::new);

    // 画像を落とす前に取得を始めた記録を作る（同じ作品の後から始まった取得に負けない）。
    let repair = if let (true, Ok(targets)) = (is_fanbox, &targets) {
        let (library, data, targets) = (Arc::clone(&library), data.clone(), Arc::clone(targets));
        blocking(move || repairs::can_record_attempt(&library, existing, &data, &targets)).await?
    } else {
        false
    };
    let request = LibraryId::now_v7();
    // 取り直した応答は前回と異なり得るため、未完了分の再試行には新しい要求 ID を割り当てる。
    let mut job_payload = if let Some((state, item)) = job {
        // 原入力の本文や数値の字句はそのままに、再開用の値だけを差し替える。
        let mut payload: BTreeMap<String, Box<RawValue>> =
            serde_json::from_str(&item.payload_json).map_err(|e| e.to_string())?;
        payload.insert(
            JOB_ACQUISITION_REQUEST.into(),
            to_raw_value(&request).map_err(|e| e.to_string())?,
        );
        payload.remove(JOB_ACQUISITION_RETRY);
        let json = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        state.jobs().set_update_job_item_payload(item.id, &json)?;
        Some((state, item.id, payload))
    } else {
        None
    };
    let route = if reader_only {
        "prepare-reader"
    } else if upgrade_images {
        "original-image"
    } else {
        "save"
    };
    {
        let (library, source, key) = (Arc::clone(&library), source.clone(), source_id.clone());
        let input = serde_json::to_vec_pretty(&data).map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(snapshot) = base_snapshot {
                library.begin_work_acquisition_from_snapshot(
                    request, &source, &key, route, snapshot,
                )?;
            } else {
                library.begin_acquisition(request, &source, EntityKind::Work, &key, route)?;
            }
            if let Err(error) = library.record_acquisition_payload(
                request,
                "work-save-input",
                &crate::library::CaptureSource::Bytes(input),
            ) {
                let _ = library.cancel_acquisition(request);
                return Err(error);
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())??;
    }
    let staging = WorkDir::create(work_root).await;
    let saved = async {
        // 衝突した応答も取得の入力に残し、棚へ資産を渡す前に止める。
        let targets = targets?;
        let staging = staging.as_ref().map_err(Clone::clone)?;
        let aliases = if matches!(source.as_str(), "fanbox" | "pixiv") || reader_only {
            let (library, data, staging) =
                (Arc::clone(&library), data.clone(), Arc::clone(staging));
            let provider = source.clone();
            let targets = Arc::clone(&targets);
            blocking(move || {
                let dir = staging.path().join("data_assets");
                let aliases = repairs::restore_held(
                    &library,
                    existing,
                    &data,
                    &dir,
                    &provider,
                    &targets,
                    !reader_only,
                )?;
                // ほかの作品が持つ同じ原寸の表紙も使い、取りに行かない（シリーズの表紙）。
                repairs::restore_shared_originals(&library, &targets, &dir)?;
                Ok::<_, String>(aliases)
            })
            .await?
        } else {
            HashMap::new()
        };
        let mut linked = data.clone();
        let download = if reader_only {
            Ok(())
        } else {
            download_and_link_assets(&mut linked, staging, &targets, cookie, user_agent).await
        };
        let asset_failure = repairs::download_result(download, repair)?;
        // FANBOX の補完では通信に失敗しても保存と試行回数を確定する。再開時にも再試行を続ける。
        if let Some((state, item_id, payload)) = job_payload.as_mut() {
            if asset_failure.is_some() {
                payload.insert(
                    JOB_ACQUISITION_RETRY.into(),
                    to_raw_value(&true).map_err(|e| e.to_string())?,
                );
                let json = serde_json::to_string(payload).map_err(|e| e.to_string())?;
                state.jobs().set_update_job_item_payload(*item_id, &json)?;
            }
        }
        let mut assets = {
            let (staging, targets) = (Arc::clone(staging), Arc::clone(&targets));
            blocking(move || staged_from(&staging.path().join("data_assets"), &targets)).await?
        };
        let observation =
            (is_fanbox && !reader_only).then(|| repairs::observation(&targets, &assets));
        for asset in &mut assets {
            if let Some(held) = aliases.get(&(asset.role.clone(), asset.name.clone())) {
                asset.name.clone_from(&held.name);
                asset.mime_type.clone_from(&held.mime_type);
                if let Some(url) = &held.url_override {
                    asset.url = Some(url.clone());
                }
            }
        }
        if reader_only {
            let (library, held) = (Arc::clone(&library), assets.clone());
            let work = existing.ok_or_else(|| "読書の対応を補う対象がありません".to_string())?;
            blocking(move || repairs::require_all_held(&library, work, &held)).await?;
        }
        let present: Vec<(String, Option<String>)> = assets
            .iter()
            .filter(|a| a.role == "illustration")
            .map(|a| (a.name.clone(), a.url.clone()))
            .collect();
        let missing = missing_references(
            &data,
            &source,
            present.iter().map(|(n, u)| (n.as_str(), u.as_deref())),
        );
        let (library, data, source, key) = (
            Arc::clone(&library),
            data.clone(),
            source.clone(),
            source_id.clone(),
        );
        let staging = Arc::clone(staging);
        let result = tauri::async_runtime::spawn_blocking(move || {
            let _staging = staging;
            let save = WorkSave {
                request,
                provider: &source,
                key: &key,
                route,
                data: &data,
                assets,
            };
            if cover_only_upgrade {
                library.save_work(save)
            } else {
                library.save_readable_work(save, observation)
            }
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok::<_, ShelfSaveError>((result, missing, asset_failure))
    }
    .await;
    if let Ok(staging) = staging {
        staging.remove().await;
    }
    let (result, mut missing, asset_failure) = match saved {
        Ok(saved) => saved,
        Err(error) => {
            // 画像を落とせなかったなど、棚へ渡す前に止まった取得を閉じる（渡した後は棚が閉じている）。
            let library = Arc::clone(&library);
            let _ = blocking(move || {
                library
                    .cancel_acquisition(request)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            })
            .await;
            return Err(error);
        }
    };
    super::shelf_profiles::save(work_root, Arc::clone(&library), &source, &data).await;
    shelf.forget_derived();
    {
        let library = Arc::clone(&library);
        let work = result.entity_id;
        blocking(move || {
            after_saves(library, &[work]);
            Ok(())
        })
        .await?;
    }
    if let Some(error) = asset_failure {
        return Err(error.into());
    }
    if source == "pixiv" {
        missing = references_left_by_edit(
            Arc::clone(&library),
            result.entity_id,
            result.snapshot_id,
            missing,
        )
        .await;
    }
    let card = card(Arc::clone(&library), result.entity_id).await?;
    Ok(ShelfSaved {
        work: result.entity_id,
        title: card.title,
        text_length: card.text_length as i64,
        version: card.version_number as i64,
        revised: result.created_revision && existing.is_some(),
        created: existing.is_none(),
        missing_references: missing,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("piep-save-{}", LibraryId::now_v7()));
            std::fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn save_pixiv_fixture(dir: &Path, data: &Value) -> (Library, LibraryId) {
        let library = Library::create(&dir.join("shelf")).unwrap();
        let targets = extract_download_targets(data, false).unwrap();
        let assets = targets
            .downloads()
            .iter()
            .map(|target| {
                let path = dir.join(&target.filename);
                std::fs::write(&path, b"image").unwrap();
                StagedAsset {
                    role: target.role().into(),
                    name: target.filename.clone(),
                    path,
                    url: Some(target.url.clone()),
                    mime_type: Some("image/jpeg".into()),
                }
            })
            .collect();
        let saved = library
            .save_readable_work(
                WorkSave {
                    request: LibraryId::now_v7(),
                    provider: "pixiv",
                    key: "1",
                    route: "save",
                    data,
                    assets,
                },
                None,
            )
            .unwrap();
        (library, saved.entity_id)
    }

    #[test]
    fn d017_save_shortcut_detects_a_new_pixiv_image_in_the_same_slot() {
        let dir = Temp::new();
        let mut data = json!({
            "detail": {"title": "作品"}, "text": "本文[uploadedimage:1]",
            "images": {"1": {"urls": {"original": "https://i.pximg.net/img-original/img/2024/01/02/03/04/05/101_p0.jpg"}}}
        });
        let (library, work) = save_pixiv_fixture(&dir.0, &data);
        assert!(unchanged_on_shelf(&library, work, &data, "pixiv").unwrap());
        data["images"]["1"]["urls"]["original"] =
            json!("https://i.pximg.net/img-original/img/2024/01/02/03/04/05/102_p0.jpg");
        assert!(!unchanged_on_shelf(&library, work, &data, "pixiv").unwrap());
    }

    #[test]
    fn d017_save_shortcut_accepts_a_different_reduced_url_for_the_same_pixiv_cover() {
        let dir = Temp::new();
        let cover = "https://i.pximg.net/c/240x480/novel-cover-master/img/2024/01/02/03/04/05/ci1_x_master1200.jpg";
        let mut data = json!({"detail": {"title": "作品"}, "text": "本文", "cover_url": cover});
        let (library, work) = save_pixiv_fixture(&dir.0, &data);
        assert!(unchanged_on_shelf(&library, work, &data, "pixiv").unwrap());
        data["cover_url"] = json!(cover.replace("240x480", "480x960"));
        assert!(unchanged_on_shelf(&library, work, &data, "pixiv").unwrap());
    }

    #[test]
    fn only_what_the_body_points_at_and_could_not_be_seen_is_missing() {
        let data = serde_json::json!({ "text": "a[uploadedimage:1]b[uploadedimage:2]" });
        let held = [
            (
                "inline_1.png",
                Some("https://i.pximg.net/img-original/1.png"),
            ),
            (
                "inline_2.png",
                Some("https://s.pximg.net/common/images/limit_mypixiv_s.png"),
            ),
        ];
        let missing = missing_references(&data, "pixiv", held);
        assert_eq!(missing.len(), 1);
        assert!(missing_references(&data, "fanbox", []).is_empty());
    }
}
