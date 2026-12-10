//! 保存フォルダーの再取り込みを棚で行う。
//!
//! 保存フォルダー（`<取得元>/<作品の番号>/v<版>/`）に残った作品のうち、棚にまだ版の無いものを、
//! 取り寄せずにフォルダーの中身のまま棚へ保存する。版は番号の順に保存するので、棚の版の記録も
//! 同じ順に並ぶ。識別だけが先にできた作品（取得元の一覧や関係から作られ、保存が一度も確定して
//! いない）も版が無いので入れる。棚から外した作品には触れない（外した作品を勝手に戻さない）。
//!
//! 前の再取り込みが途中の版で止まった作品は、続きから入れる。どの版まで入ったかは、取得の入力に
//! 記録した応答の指紋で照らし合わせ、棚の最後の取得がその続きの手前の版の再取り込みであるとき
//! だけ続ける。取り込みの開始時と確定時に棚の状態を確かめる。版が読めない・保存できない
//! ときは、その作品の残りの版を止める（後ろの版を先に積むと、版の順が入れ替わる）。
//! 保存フォルダーを手で組んで戻す使い方（削除された作品を EPUB から戻すなど）も同じ道を通る。

use crate::commands::shelf::Shelf;
use crate::library::{Fingerprint, Library, LibraryId, ReimportBase, ReimportState};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::Manager;

const MAX_BACKUP_METADATA_BYTES: u64 = 64 * 1024 * 1024;
const MAX_REIMPORT_VERSIONS_PER_WORK: usize = 10_000;

fn archive_metadata_is_link(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn canonical_reimport_directory(path: &Path, root: &Path) -> Result<PathBuf, String> {
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| format!("Reimport directory metadata failed: {error}"))?;
    if archive_metadata_is_link(&metadata) || !metadata.file_type().is_dir() {
        return Err("Reimport directory must be a real directory, not a link".to_string());
    }
    let canonical = path
        .canonicalize()
        .map_err(|error| format!("Reimport directory resolution failed: {error}"))?;
    if !canonical.starts_with(root) {
        return Err("Reimport directory escapes the library storage".to_string());
    }
    Ok(canonical)
}

fn canonical_reimport_json(path: &Path, version_root: &Path) -> Result<PathBuf, String> {
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| format!("Reimport JSON metadata failed: {error}"))?;
    if archive_metadata_is_link(&metadata) || !metadata.file_type().is_file() {
        return Err("Reimport JSON must be a real regular file, not a link".to_string());
    }
    if metadata.len() > MAX_BACKUP_METADATA_BYTES {
        return Err(format!(
            "Reimport JSON is too large: {} bytes (limit {})",
            metadata.len(),
            MAX_BACKUP_METADATA_BYTES
        ));
    }
    let canonical = path
        .canonicalize()
        .map_err(|error| format!("Reimport JSON resolution failed: {error}"))?;
    if !canonical.starts_with(version_root) {
        return Err("Reimport JSON escapes its version directory".to_string());
    }
    Ok(canonical)
}

/// 保存フォルダーを走査した結果。
///
/// **件数だけでは足りない。** 途中で読めないものがあっても取り込みは続くので、
/// 何件入って何件を飛ばしたのかを両方返す。飛ばした理由は画面に出す。
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReimportOutcome {
    pub imported: i64,
    pub skipped: Vec<String>,
}

/// 取り込む保存フォルダー。アプリのフォルダーの中の `downloads`（取得元・作品の番号・版で分けた形）。
const FOLDER: &str = "downloads";

fn folder(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(FOLDER))
        .map_err(|e| e.to_string())
}

/// 保存フォルダーに残った一作品（版は番号の順）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FolderWork {
    pub source: String,
    pub key: String,
    pub versions: Vec<PathBuf>,
}

fn safe_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 128
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

/// 保存先の作品のフォルダーを数える。リンクや保存先の外を指すフォルダーは断る。
pub(crate) fn folder_works(storage: &Path) -> Result<Vec<FolderWork>, String> {
    if !storage.try_exists().map_err(|e| e.to_string())? {
        return Ok(Vec::new());
    }
    let metadata = std::fs::symlink_metadata(storage).map_err(|e| e.to_string())?;
    if archive_metadata_is_link(&metadata) || !metadata.file_type().is_dir() {
        return Err("保存先がフォルダーではありません".into());
    }
    let storage = storage.canonicalize().map_err(|e| e.to_string())?;
    let mut works = Vec::new();
    for source in ["pixiv", "fanbox"] {
        let source_path = storage.join(source);
        if !source_path.try_exists().map_err(|e| e.to_string())? {
            continue;
        }
        let source_root = canonical_reimport_directory(&source_path, &storage)?;
        let mut entries = std::fs::read_dir(&source_root)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let key = entry.file_name().to_string_lossy().into_owned();
            if !safe_key(&key) {
                continue;
            }
            let Ok(work_root) = canonical_reimport_directory(&entry.path(), &source_root) else {
                continue;
            };
            let mut versions = Vec::new();
            for version in std::fs::read_dir(&work_root).map_err(|e| e.to_string())? {
                let version = version.map_err(|e| e.to_string())?;
                let name = version.file_name().to_string_lossy().into_owned();
                let Some(number) = name
                    .strip_prefix('v')
                    .and_then(|n| n.parse::<i64>().ok())
                    .filter(|n| *n > 0 && name == format!("v{n}"))
                else {
                    continue;
                };
                let path = canonical_reimport_directory(&version.path(), &work_root)?;
                versions.push((number, path));
                if versions.len() > MAX_REIMPORT_VERSIONS_PER_WORK {
                    return Err(format!("{source}/{key} の版が多すぎます"));
                }
            }
            if versions.is_empty() {
                continue;
            }
            versions.sort_by_key(|(number, _)| *number);
            works.push(FolderWork {
                source: source.into(),
                key,
                versions: versions.into_iter().map(|(_, path)| path).collect(),
            });
        }
    }
    Ok(works)
}

/// 版のフォルダーの応答（`original.json`、無ければ `data.json`）。FANBOX は投稿の形に戻す。
pub(crate) fn version_data(source: &str, version: &Path) -> Result<serde_json::Value, String> {
    let original = version.join("original.json");
    let json = if original.try_exists().map_err(|e| e.to_string())? {
        canonical_reimport_json(&original, version)?
    } else {
        let data = version.join("data.json");
        if !data.try_exists().map_err(|e| e.to_string())? {
            return Err("original.json も data.json もありません".into());
        }
        canonical_reimport_json(&data, version)?
    };
    let text = std::fs::read_to_string(&json).map_err(|e| e.to_string())?;
    let data: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    if source == "fanbox" {
        crate::fanbox_api::payload::into_post(data)
            .ok_or_else(|| "FANBOX の投稿の形を読めません".to_string())
    } else {
        Ok(data)
    }
}

/// その作品の何番目の版から入れるかと、続きの基準になる棚の版・取得を返す。
fn first_version_to_import(
    library: &Library,
    work: &FolderWork,
) -> Result<Option<(usize, Option<ReimportBase>)>, String> {
    let state = library
        .reimport_state(&work.source, &work.key)
        .map_err(|e| e.to_string())?;
    let (acquisitions, base) = match state {
        ReimportState::NeverSaved => return Ok(Some((0, None))),
        ReimportState::OnShelf {
            snapshot,
            last_acquisition: Some(acquisition),
            acquisitions,
        } => (
            acquisitions,
            ReimportBase {
                snapshot,
                acquisition,
            },
        ),
        _ => return Ok(None),
    };
    // 棚の最後の取得が再取り込みでなければ、そのあと別の経路で保存している。続けない。
    let Some(Some(last)) = acquisitions.last().copied() else {
        return Ok(None);
    };
    let imported: std::collections::HashSet<Fingerprint> =
        acquisitions.iter().flatten().copied().collect();
    // 頭から順に、入った版を数える。
    let mut done = 0;
    let mut last_at = None;
    for version in &work.versions {
        let Ok(data) = version_data(&work.source, version) else {
            break;
        };
        let input = Fingerprint::of(&crate::commands::downloader::shelf::folder_input(&data)?);
        if !imported.contains(&input) {
            break;
        }
        done += 1;
        if input == last {
            last_at = Some(done);
        }
    }
    // 最後の取得が、入った版の最後のものであるときだけ続ける。
    Ok((last_at == Some(done) && done < work.versions.len()).then_some((done, Some(base))))
}

/// 保存フォルダーに残った作品のうち、棚にまだ無いものを棚へ保存する。
pub(crate) async fn reimport_into_shelf(
    library: Arc<Library>,
    storage: PathBuf,
) -> Result<ReimportOutcome, String> {
    let works = {
        let library = Arc::clone(&library);
        tokio::task::spawn_blocking(move || {
            let works = folder_works(&storage)?;
            let mut missing = Vec::new();
            for mut work in works {
                if let Some((first, base)) = first_version_to_import(&library, &work)? {
                    work.versions.drain(..first);
                    missing.push((work, base));
                }
            }
            Ok::<_, String>(missing)
        })
        .await
        .map_err(|e| e.to_string())??
    };
    let mut outcome = ReimportOutcome {
        imported: 0,
        skipped: Vec::new(),
    };
    let mut saved_works = Vec::new();
    for (work, mut base) in works {
        let mut saved = 0;
        let mut failure = None;
        for version in &work.versions {
            let data = match version_data(&work.source, version) {
                Ok(data) => data,
                Err(error) => {
                    failure = Some(format!("{}: {error}", version.display()));
                    break;
                }
            };
            let request = LibraryId::now_v7();
            match crate::commands::downloader::shelf::save_folder_to_shelf(
                Arc::clone(&library),
                data,
                work.source.clone(),
                work.key.clone(),
                version.join("data_assets"),
                request,
                base,
            )
            .await
            {
                Ok(result) => {
                    base = Some(ReimportBase {
                        snapshot: result.snapshot_id,
                        acquisition: request,
                    });
                    let id = result.entity_id;
                    saved += 1;
                    if !saved_works.contains(&id) {
                        saved_works.push(id);
                    }
                }
                Err(error) => {
                    failure = Some(format!("{}: {error}", version.display()));
                    break;
                }
            }
        }
        if saved > 0 {
            outcome.imported += 1;
        }
        if let Some(reason) = failure {
            outcome
                .skipped
                .push(format!("{}/{}（{reason}）", work.source, work.key));
        }
    }
    if !saved_works.is_empty() {
        let library = Arc::clone(&library);
        tokio::task::spawn_blocking(move || {
            crate::commands::downloader::shelf::after_saves(library, &saved_works);
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    Ok(outcome)
}

/// 保存フォルダーを調べ、棚にまだ無い作品を棚へ戻す。
#[tauri::command]
pub async fn shelf_reimport_folders(app: tauri::AppHandle) -> Result<ReimportOutcome, String> {
    let shelf = app.state::<Arc<Shelf>>().inner().clone();
    let library = shelf.library()?;
    let storage = folder(&app)?;
    let outcome = reimport_into_shelf(library, storage).await?;
    shelf.forget_derived();
    Ok(outcome)
}

#[cfg(test)]
#[path = "reimport_tests.rs"]
mod tests;
