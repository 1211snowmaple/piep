//! EPUB エクスポート用 Tauri コマンド（進捗イベント付き）。

use crate::epub::builder::{sanitize_epub_filename, EpubBuilder};
use crate::epub::converter;
use crate::epub::intermediate::*;
use crate::epub::template::{template_file_purpose, EpubRenderer, TemplateManager, TEMPLATE_FILES};
use crate::epub::validate;
use crate::AppState;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

/// 書き出しごとに集める検査結果の上限。何百冊でも通知が壊れないようにする。
const MAX_REPORTED_ISSUES: usize = 50;

/// 中止の要求が開始の要求を追い越すことがある。開始が届くまで操作の ID を控え、
/// 早く押した中止を取りこぼさない。役に立つのは最近の要求だけなので、件数を限る。
const MAX_PENDING_EPUB_CANCELS: usize = 64;

/// 書き出しを途中でやめるための合図。
///
/// 数百冊をキューに入れて実行したら、終わるまで止められなかった。1 冊の書き出しは
/// 中断しない。半端な EPUB を残さないよう、いま作っている本は書き切ってから止まる。
#[derive(Debug, Default)]
struct EpubExportState {
    active_id: Option<String>,
    cancel_requested: bool,
    pending_cancels: Vec<String>,
}

static EPUB_EXPORT_STATE: parking_lot::Mutex<EpubExportState> =
    parking_lot::Mutex::new(EpubExportState {
        active_id: None,
        cancel_requested: false,
        pending_cancels: Vec::new(),
    });

#[derive(Debug)]
struct EpubExportGuard<'a>(&'a parking_lot::Mutex<EpubExportState>);

impl Drop for EpubExportGuard<'_> {
    fn drop(&mut self) {
        let mut state = self.0.lock();
        state.active_id = None;
        state.cancel_requested = false;
    }
}

fn valid_epub_operation_id(operation_id: &str) -> bool {
    !operation_id.is_empty() && operation_id.len() <= 128
}

fn begin_epub_export<'a>(
    state: &'a parking_lot::Mutex<EpubExportState>,
    operation_id: &str,
) -> Result<EpubExportGuard<'a>, String> {
    if !valid_epub_operation_id(operation_id) {
        return Err("EPUBの操作IDが不正です".to_string());
    }
    let mut current = state.lock();
    if current.active_id.is_some() {
        return Err("EPUBの書き出しは既に実行中です".to_string());
    }
    current.cancel_requested = current
        .pending_cancels
        .iter()
        .position(|id| id == operation_id)
        .map(|index| {
            current.pending_cancels.remove(index);
            true
        })
        .unwrap_or(false);
    current.active_id = Some(operation_id.to_string());
    Ok(EpubExportGuard(state))
}

fn request_epub_export_cancel(
    state: &parking_lot::Mutex<EpubExportState>,
    operation_id: &str,
) -> Result<(), String> {
    if !valid_epub_operation_id(operation_id) {
        return Err("EPUBの操作IDが不正です".to_string());
    }
    let mut current = state.lock();
    if current.active_id.as_deref() == Some(operation_id) {
        current.cancel_requested = true;
    } else if !current.pending_cancels.iter().any(|id| id == operation_id) {
        if current.pending_cancels.len() == MAX_PENDING_EPUB_CANCELS {
            current.pending_cancels.remove(0);
        }
        current.pending_cancels.push(operation_id.to_string());
    }
    Ok(())
}

fn epub_export_canceled(state: &parking_lot::Mutex<EpubExportState>, operation_id: &str) -> bool {
    let current = state.lock();
    current.active_id.as_deref() == Some(operation_id) && current.cancel_requested
}

/// 走っている書き出しに、中止を頼む。
///
/// **すぐには止まらない。** 印を立てるだけで、今の一件が終わったところで降りる。
/// そこまでに出来た EPUB は残り、残りはキューに残る。
///
/// 開始の IPC より先に届いても、その操作IDの開始時に中止を反映する。
#[tauri::command]
pub async fn cancel_epub_export(operation_id: String) -> Result<(), String> {
    request_epub_export_cancel(&EPUB_EXPORT_STATE, &operation_id)
}

fn get_templates_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {}", e))?;
    Ok(app_data.join("templates"))
}

fn get_template_manager(app: &tauri::AppHandle) -> Result<TemplateManager, String> {
    let dir = get_templates_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let manager = TemplateManager::new(dir);
    manager.initialize_defaults()?;
    Ok(manager)
}

fn emit_progress(app: &tauri::AppHandle, progress: &ExportProgress) {
    let _ = app.emit("epub-export-progress", progress);
}

/// 取得元の形へ組み直した編集を、書き出し用の JSON へ差し込む。
fn apply_edited_source(
    source: &str,
    data: &mut serde_json::Value,
    edit: crate::models::EditedSourceForm,
) -> Vec<crate::models::AssetEntry> {
    // 空の本文も反映済みの編集。文字数で有無を判定すると、本文を消した編集や
    // 挿絵だけの編集を無視し、取り込んだ本文が書き出しに戻ってしまう。
    let added_images = edit.added_images;

    if source == "pixiv" {
        data["text"] = serde_json::Value::String(edit.pixiv_text.clone());
        if let Some(detail) = data
            .get_mut("detail")
            .and_then(|value| value.as_object_mut())
        {
            detail.insert(
                "text".to_string(),
                serde_json::Value::String(edit.pixiv_text),
            );
        }
    } else if source == "fanbox" {
        if let Some(body) = data.get_mut("body").and_then(|value| value.as_object_mut()) {
            body.insert(
                "blocks".to_string(),
                serde_json::Value::Array(edit.fanbox_blocks),
            );
            // 古いプレーンテキスト形式で読む経路のための控え。
            body.insert(
                "text".to_string(),
                serde_json::Value::String(edit.plain_text),
            );
        }
    }
    added_images
}

/// 編集画面で足した絵を、本文が指している名前（ファイル名の幹）で本へ加える。
///
/// 書き出しが拾う挿絵は版の置き場（`data_assets/illustrations/`）にあるものだけ
/// なので、足した絵は本文から指されていても本に入らず、空の枠だけが残っていた。
fn add_edited_images(manifest: &mut EpubManifest, added: &[crate::models::AssetEntry]) {
    for asset in added {
        let path = Path::new(&asset.local_path);
        let Some(stem) = path.file_stem().and_then(|stem| stem.to_str()) else {
            continue;
        };
        let id = format!("img-{stem}");
        let illustrations = &mut manifest.content.illustrations;
        if illustrations.iter().any(|image| image.id == id) {
            continue;
        }
        illustrations.push(EpubImage {
            id,
            local_path: asset.local_path.clone(),
            mime_type: asset
                .mime_type
                .clone()
                .unwrap_or_else(|| "image/jpeg".to_string()),
            alt_text: Some(format!("挿絵 {stem}")),
            caption: None,
            width: None,
            height: None,
        });
    }
}

/// 棚の作品を中間形式に変換する。書き出した一時の置き場は、本を組み終えるまで持っておく。
pub fn load_shelf_manifest(
    library: &crate::library::Library,
    work: crate::library::LibraryId,
) -> Result<
    (
        EpubManifest,
        String,
        String,
        crate::library_epub::ShelfEpubStaging,
    ),
    String,
> {
    let source = library.epub_source(work).map_err(|e| e.to_string())?;
    let crate::library_epub::ShelfEpubSource {
        mut data,
        provider,
        title,
        attachments,
        recognized,
        edit,
        cover,
        staging,
    } = source;
    if provider == "fanbox" {
        data = crate::fanbox_api::payload::into_post(data).ok_or_else(|| {
            "FANBOX投稿JSONの形式を解釈できないためEPUBを作成できません".to_string()
        })?;
    }
    // 添付の中の本文を先に入れる。**編集より先でなければならない。** 編集はブロックを丸ごと
    // 差し替えるので、あとから入れると編集済みの本文へ二重に差し込むことになる。
    crate::attachment::apply_attachment_text(&mut data, &provider, &attachments, &recognized);
    let added_images = edit
        .map(|edit| apply_edited_source(&provider, &mut data, edit))
        .unwrap_or_default();
    let targets =
        crate::downloader::asset_downloader::extract_download_targets(&data, provider == "fanbox")?;
    targets.inject_local_paths(&mut data, "data_assets");
    // 応答に同じ名前の欄があっても使わない。表紙に開いてよいのは、棚が書き出した画像だけ。
    match (cover, data.as_object_mut()) {
        (Some(cover), Some(data)) => {
            data.insert(
                "localCoverPath".into(),
                cover.to_string_lossy().into_owned().into(),
            );
        }
        (None, Some(data)) => {
            data.remove("localCoverPath");
        }
        (_, None) => {}
    }
    let mut manifest = converter::convert_to_manifest(&data, &provider, &staging.assets_dir())?;
    add_edited_images(&mut manifest, &added_images);
    Ok((manifest, provider, title, staging))
}

/// 読み込んだ一冊。棚の作品は、書き出した一時の置き場を手放すまで画像が読める。
struct LoadedWork {
    pub manifest: EpubManifest,
    pub source: String,
    pub title: String,
    pub _staging: Option<crate::library_epub::ShelfEpubStaging>,
}

/// 棚の作品を一冊分読む。
fn load_work_manifest(
    shelf: &crate::commands::shelf::Shelf,
    work: EpubWork,
) -> Result<LoadedWork, String> {
    let library = shelf.library()?;
    let (manifest, source, title, staging) = load_shelf_manifest(&library, work)?;
    Ok(LoadedWork {
        manifest,
        source,
        title,
        _staging: Some(staging),
    })
}

/// 進み具合に出す題。読めなければ ID。
fn work_title(shelf: &crate::commands::shelf::Shelf, work: EpubWork) -> String {
    shelf
        .library()
        .ok()
        .and_then(|library| library.work_card(work).ok())
        .map(|card| card.title)
        .unwrap_or_else(|| format!("ID {work}"))
}

/// 作品の中でのページ番号を、束ねた本での番号へ読み替える。
///
/// 単純に足し算でずらしていたが、長いページは XHTML を割ってあるので、
/// 「N 番目のページ」と「ページ N」はもう同じではない。作品ごとに作った
/// 対応表で引き直す ―― 割られた作品を束ねると、足し算では別の場所を指した。
fn remap_page_jump_targets(html: &str, mapping: &HashMap<u32, u32>) -> String {
    static PAGE_HREF: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"href="page_(\d{3,})(?:_(\d+))?\.xhtml""#)
            .expect("valid page href regex")
    });
    PAGE_HREF
        .replace_all(html, |captures: &regex::Captures| {
            let page: u32 = captures[1].parse().unwrap_or(0);
            match mapping.get(&page) {
                Some(next) => format!(r#"href="page_{:03}.xhtml""#, next),
                // 行き先の分からない番号は、そのままにしておく。書き換えて
                // 別の作品を指すより、そこで止まったほうがまだ分かる。
                None => captures[0].to_string(),
            }
        })
        .into_owned()
}

/// 元の manifest 1つが、コレクションの EPUB では1つ以上の章になる。
/// つなげる前に画像の参照と章のアンカーに名前空間を付け、どちらも
/// `image-0` や `chapter-001` を持つ2つの投稿が交差してリンクしないようにする。
fn namespace_manifest_for_collection(
    manifest: &mut EpubManifest,
    work_index: usize,
    work_title: &str,
) {
    let prefix = format!("w{:04}", work_index + 1);
    let mut image_keys: HashMap<String, String> = HashMap::new();
    for (image_index, image) in manifest
        .content
        .cover_image
        .iter_mut()
        .chain(manifest.content.illustrations.iter_mut())
        .enumerate()
    {
        let stem = Path::new(&image.local_path)
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("image")
            .to_string();
        let unique = format!("{prefix}-img{:04}", image_index + 1);
        image_keys.insert(stem.clone(), unique.clone());
        for asset_prefix in ["illust_", "inline_"] {
            if let Some(rest) = stem.strip_prefix(asset_prefix) {
                image_keys.insert(rest.to_string(), unique.clone());
            }
        }
        image_keys.insert(image.id.clone(), unique.clone());
        image.id = unique;
    }
    let image_regex = regex::Regex::new(r#"(?i)(<img\b[^>]*\bsrc\s*=\s*[\"'])([^\"']+)([\"'])"#)
        .expect("collection EPUB image regex");
    let source_url = manifest.core.main_entity_of_page.clone();
    let author = manifest.core.author.name.clone();
    let source = manifest.provider.source.clone();
    for (page_index, page) in manifest.content.pages.iter_mut().enumerate() {
        let rewritten =
            image_regex.replace_all(&page.html_content, |captures: &regex::Captures<'_>| {
                let src = captures
                    .get(2)
                    .map(|value| value.as_str())
                    .unwrap_or_default();
                let stem = src
                    .rsplit('/')
                    .next()
                    .and_then(|value| Path::new(value).file_stem())
                    .and_then(|value| value.to_str())
                    .unwrap_or(src);
                match image_keys.get(stem) {
                    Some(unique) => format!("{}{}{}", &captures[1], unique, &captures[3]),
                    None => captures[0].to_string(),
                }
            });
        page.html_content = rewritten.into_owned();
        for chapter in &mut page.chapters {
            let previous = chapter.id.clone();
            let next = format!("{prefix}-{previous}");
            page.html_content = page
                .html_content
                .replace(&format!("id=\"{previous}\""), &format!("id=\"{next}\""))
                .replace(
                    &format!("href=\"#{previous}\""),
                    &format!("href=\"#{next}\""),
                );
            chapter.id = next;
        }
        page.title = Some(if page_index == 0 {
            work_title.to_string()
        } else {
            format!("{work_title}（{}）", page_index + 1)
        });
        if page_index == 0 {
            let heading = format!(
                "<section class=\"collection-work-heading\"><h1>{}</h1><p>{} · {}</p><p><a href=\"{}\">元ページ</a></p></section><hr />",
                crate::epub::xhtml::escape_text(work_title),
                crate::epub::xhtml::escape_text(&author),
                crate::epub::xhtml::escape_text(&source),
                crate::epub::xhtml::escape_attr(&source_url),
            );
            page.html_content = format!("{heading}{}", page.html_content);
        }
    }
}

/// 一冊にまとめるコレクションの、本に書く情報。
struct CollectionBook {
    id: String,
    name: String,
    description: Option<String>,
    revision: i64,
}

/// `works` の真偽は、その作品が表紙に選ばれているか。
fn merge_collection_manifests(
    collection: &CollectionBook,
    mut works: Vec<(bool, EpubManifest)>,
) -> Result<EpubManifest, String> {
    if works.is_empty() {
        return Err("コレクションに書き出せる作品がありません".to_string());
    }
    let first = works[0].1.clone();
    let mut authors = works
        .iter()
        .map(|(_, manifest)| manifest.core.author.name.trim().to_string())
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>();
    authors.sort();
    authors.dedup();
    let author = if authors.len() == 1 {
        first.core.author.clone()
    } else {
        EpubAuthor {
            name: "複数作者".to_string(),
            id: format!("piep:collection:{}:authors", collection.id),
            account: None,
            url: None,
            icon_url: None,
        }
    };
    let mut keywords = Vec::new();
    let mut tags = Vec::new();
    let mut seen_tags = HashSet::new();
    let mut pages = Vec::new();
    let mut illustrations = Vec::new();
    let mut attachments = Vec::new();
    let mut cover_image = None;
    let mut stats = EpubStats::default();
    let mut published_dates = Vec::new();
    let mut modified_dates = Vec::new();
    for (work_index, (chosen_cover, mut manifest)) in works.drain(..).enumerate() {
        let work_title = manifest.core.name.clone();
        namespace_manifest_for_collection(&mut manifest, work_index, &work_title);
        for keyword in manifest.core.keywords.drain(..) {
            if !keywords.contains(&keyword) {
                keywords.push(keyword);
            }
        }
        for tag in manifest.core.tags.drain(..) {
            if seen_tags.insert(tag.name.clone()) {
                tags.push(tag);
            }
        }
        if !manifest.core.date_published.trim().is_empty() {
            published_dates.push(manifest.core.date_published.clone());
        }
        if let Some(value) = manifest.core.date_modified.clone() {
            modified_dates.push(value);
        }
        if let Some(image) = manifest.content.cover_image.take() {
            if chosen_cover || cover_image.is_none() {
                if let Some(previous) = cover_image.replace(image) {
                    illustrations.push(previous);
                }
            } else {
                illustrations.push(image);
            }
        }
        illustrations.append(&mut manifest.content.illustrations);
        attachments.append(&mut manifest.content.attachments);
        // 束ねた本ではページ番号を通しで振り直す。作品ごとに焼き込まれた
        // ページ内移動のリンクも一緒にずらさないと、2 作目の「2ページへ」が
        // 1 作目の 2 ページ目を指す ―― 行き先はあるのに、別の作品になる。
        // 割られたページも、束ねた本では 1 枚ずつの通し番号を持つ。作品の中で
        // 使われていたページ番号との対応表を先に作ってから、本文のリンクを
        // 引き直す。
        let base = pages.len() as u32;
        let work_pages = std::mem::take(&mut manifest.content.pages);
        let mut mapping: HashMap<u32, u32> = HashMap::new();
        for (index, page) in work_pages.iter().enumerate() {
            if page.part == 0 {
                mapping.insert(page.order, base + index as u32 + 1);
            }
        }
        for (index, mut page) in work_pages.into_iter().enumerate() {
            page.order = base + index as u32 + 1;
            page.part = 0;
            page.html_content = remap_page_jump_targets(&page.html_content, &mapping);
            pages.push(page);
        }
        stats.text_length = stats.text_length.saturating_add(manifest.stats.text_length);
        stats.adult |= manifest.stats.adult;
    }
    stats.page_count = pages.len() as u32;
    stats.chapter_count = pages.iter().map(|page| page.chapters.len() as u32).sum();
    stats.image_count = illustrations.len() as u32 + u32::from(cover_image.is_some());
    stats.attachment_count = attachments.len() as u32;
    published_dates.sort();
    modified_dates.sort();
    let description_text = collection.description.clone();
    let description = description_text
        .as_deref()
        .map(|value| format!("<p>{}</p>", crate::epub::xhtml::escape_text(value)));
    Ok(EpubManifest {
        core: EpubCore {
            id_: crate::epub::meta::uuid_urn(&format!(
                "piep:collection:{}:revision:{}",
                collection.id, collection.revision
            )),
            name: collection.name.clone(),
            author,
            description,
            description_text,
            keywords,
            tags,
            date_published: published_dates
                .first()
                .cloned()
                .unwrap_or_else(|| chrono::Utc::now().format("%Y-%m-%d").to_string()),
            date_modified: modified_dates.last().cloned(),
            main_entity_of_page: format!("piep://collections/{}", collection.id),
            is_part_of: Some(EpubSeries {
                name: collection.name.clone(),
                order: None,
                id: Some(collection.id.clone()),
                url: None,
            }),
            language: first.core.language,
            publisher: "piep".to_string(),
        },
        provider: ProviderData {
            source: "collection".to_string(),
            novel_id: None,
            post_id: None,
            series_id: Some(collection.id.clone()),
            post_type: None,
        },
        content: EpubContent {
            pages,
            cover_image,
            illustrations,
            attachments,
            text_length: stats.text_length,
        },
        stats,
    })
}

fn resolve_template(manager: &TemplateManager, template_name: &str, source: &str) -> String {
    if template_name == "__auto__" {
        manager.resolve_for_source(source)
    } else {
        template_name.to_string()
    }
}

/// 同じ名前の別のコレクションを上書きしないファイル名。同じコレクションは同じ名前になる。
fn collection_output_filename(book: &CollectionBook) -> String {
    let name = sanitize_epub_filename(&book.name);
    let stem = name.strip_suffix(".epub").unwrap_or(&name);
    // ID の先頭は時刻なので、続けて作ったコレクションでも異なる末尾を使う。
    let tail: String = book.id.chars().rev().take(8).collect();
    let tail: String = tail.chars().rev().collect();
    let stem: String = stem.chars().take(97).collect();
    format!("{} [collection-{tail}].epub", stem.trim_end())
}

/// 一括書き出し用の衝突しないファイル名。
///
/// タイトルだけでは、別作者の同名作品や同一シリーズの同名話が互いを上書き
/// してしまう。配信元と作品 ID を末尾に残しつつ、Windows でも扱える 120 文字
/// 以内の名前にする。
fn batch_output_filename(
    title: &str,
    source: &str,
    manifest: &EpubManifest,
    work_id: EpubWork,
) -> String {
    let provider_id = manifest
        .provider
        .novel_id
        .as_deref()
        .or(manifest.provider.post_id.as_deref())
        .filter(|id| !id.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| work_id.to_string());

    let clean_stem = |value: &str| {
        sanitize_epub_filename(value)
            .strip_suffix(".epub")
            .unwrap_or("epub_export")
            .to_string()
    };
    let source = clean_stem(source);
    let provider_id = clean_stem(&provider_id);
    let suffix = format!("[{}-{}]", source, provider_id);
    let title = clean_stem(title);
    let title_limit = 120usize.saturating_sub(suffix.chars().count() + 1);
    let title: String = title.chars().take(title_limit.max(1)).collect();

    format!("{} {}.epub", title, suffix)
}

/// 収録できなかった画像を、書き出しの結果へ載せる。
///
/// 除いたことはログにしか残っていなかった。挿絵が数枚落ちた本でも、画面には
/// 「成功」としか出ない ―― 落ちたことを知る手立てが利用者側に無かった。
fn report_skipped_images(
    builder: &EpubBuilder,
    reported_path: &Path,
    issues: &mut Vec<EpubValidationIssue>,
) {
    let skipped = builder.skipped_images();
    if skipped.is_empty() || issues.len() >= MAX_REPORTED_ISSUES {
        return;
    }
    let name = reported_path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    let shown = skipped
        .iter()
        .take(5)
        .cloned()
        .collect::<Vec<_>>()
        .join(" / ");
    let more = skipped.len().saturating_sub(5);
    issues.push(EpubValidationIssue::warning(
        "EPUB-IMAGES-SKIPPED",
        &name,
        format!(
            "{}枚の画像を収録できませんでした: {}{}",
            skipped.len(),
            shown,
            if more > 0 {
                format!(" ほか{more}枚")
            } else {
                String::new()
            }
        ),
    ));
}

/// 出来上がった EPUB を開き直して検査し、問題を積む。
fn validate_and_collect(
    path: &Path,
    reported_path: &Path,
    issues: &mut Vec<EpubValidationIssue>,
) -> bool {
    match validate::validate_epub(path) {
        Ok(report) => {
            let name = reported_path
                .file_name()
                .map(|value| value.to_string_lossy().to_string())
                .unwrap_or_default();
            for issue in report.issues {
                if issue.severity == "error" {
                    log::warn!("EPUB 検証 [{}] {}: {}", name, issue.code, issue.message);
                }
                if issues.len() < MAX_REPORTED_ISSUES {
                    issues.push(EpubValidationIssue {
                        location: format!("{} › {}", name, issue.location),
                        ..issue
                    });
                }
            }
            report.valid
        }
        Err(error) => {
            log::warn!("EPUB を検証できませんでした: {}", error);
            if issues.len() < MAX_REPORTED_ISSUES {
                issues.push(EpubValidationIssue::error(
                    "EPUB-VALIDATION-FAILED",
                    reported_path.to_string_lossy().as_ref(),
                    error,
                ));
            }
            false
        }
    }
}

/// 同じディレクトリに置く一時ファイル。組み立てや検査のエラーで drop すると、
/// 作りかけの EPUB は消え、既にある出力先は手つかずで残る。
struct StagedEpub {
    path: PathBuf,
    published: bool,
}

impl StagedEpub {
    fn create(destination: &Path) -> Result<Self, String> {
        let parent = destination
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let name = destination
            .file_name()
            .ok_or_else(|| "出力ファイル名がありません".to_string())?
            .to_string_lossy();
        for _ in 0..32 {
            let candidate = parent.join(format!(
                ".{name}.piep-{}-{:016x}.tmp",
                std::process::id(),
                rand::random::<u64>()
            ));
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&candidate)
            {
                Ok(_) => {
                    return Ok(Self {
                        path: candidate,
                        published: false,
                    })
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(format!("一時EPUBを作成できません: {error}")),
            }
        }
        Err("一時EPUBの名前を確保できません".to_string())
    }

    fn publish(mut self, destination: &Path) -> Result<(), String> {
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&self.path)
            .and_then(|file| file.sync_all())
            .map_err(|error| format!("一時EPUBを同期できません: {error}"))?;
        atomic_replace_file(&self.path, destination)?;
        self.published = true;
        sync_output_parent(destination)
    }
}

impl Drop for StagedEpub {
    fn drop(&mut self) {
        if !self.published {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

fn build_validate_and_publish(
    destination: &Path,
    build: impl FnOnce(&Path) -> Result<(), String>,
    validate: impl FnOnce(&Path) -> bool,
) -> Result<bool, String> {
    let staged = StagedEpub::create(destination)?;
    build(&staged.path)?;
    if !validate(&staged.path) {
        return Ok(false);
    }
    staged.publish(destination)?;
    Ok(true)
}

#[cfg(windows)]
fn atomic_replace_file(source: &Path, destination: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        MoveFileExW, ReplaceFileW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        REPLACEFILE_IGNORE_MERGE_ERRORS,
    };

    let source_wide = source
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let destination_wide = destination
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let result = unsafe {
        if destination.exists() {
            ReplaceFileW(
                PCWSTR(destination_wide.as_ptr()),
                PCWSTR(source_wide.as_ptr()),
                PCWSTR::null(),
                REPLACEFILE_IGNORE_MERGE_ERRORS,
                None,
                None,
            )
        } else {
            MoveFileExW(
                PCWSTR(source_wide.as_ptr()),
                PCWSTR(destination_wide.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        }
    };
    result.map_err(|error| {
        format!(
            "EPUBを置き換えられません ({}): {error}",
            destination.display()
        )
    })
}

#[cfg(not(windows))]
fn atomic_replace_file(source: &Path, destination: &Path) -> Result<(), String> {
    std::fs::rename(source, destination).map_err(|error| {
        format!(
            "EPUBを置き換えられません ({}): {error}",
            destination.display()
        )
    })
}

#[cfg(unix)]
fn sync_output_parent(destination: &Path) -> Result<(), String> {
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| format!("EPUB出力先を同期できません: {error}"))
}

#[cfg(not(unix))]
fn sync_output_parent(_destination: &Path) -> Result<(), String> {
    Ok(())
}

fn deduplicate_work_ids(work_ids: Vec<EpubWork>) -> Vec<EpubWork> {
    let mut seen = HashSet::with_capacity(work_ids.len());
    work_ids
        .into_iter()
        .filter(|work_id| seen.insert(*work_id))
        .collect()
}

// ============================================================
// 単体エクスポート
// ============================================================

/// 収録する回（表紙に選ばれているか・作品・題）と、収録できない回の題。
type CollectionParts = (CollectionBook, Vec<(bool, EpubWork, String)>, Vec<String>);

/// 棚のコレクション。表紙は表紙に選んだ作品の表紙と同じ画像の回。
fn collection_parts_on_shelf(
    library: &crate::library::Library,
    target: crate::library::LibraryId,
) -> Result<CollectionParts, String> {
    let detail = library
        .collection_detail(target)
        .map_err(|e| e.to_string())?;
    if detail.members.is_empty() {
        return Err("コレクションに作品がありません".to_string());
    }
    let mut exportable = Vec::new();
    let mut missing = Vec::new();
    for member in &detail.members {
        match &member.work {
            Some(work) if member.text_length > 0 => exportable.push((
                detail.summary.cover.is_some() && member.cover == detail.summary.cover,
                work.id,
                member.title.clone(),
            )),
            _ => missing.push(member.title.clone()),
        }
    }
    let book = CollectionBook {
        id: detail.summary.id.to_string(),
        name: detail.summary.name.clone(),
        description: detail.summary.description.clone(),
        revision: detail.summary.revision,
    };
    Ok((book, exportable, missing))
}

/// コレクションの順序をそのまま一冊の reading order / 目次へ変換する。
/// 作品ごとの出所と作者は各作品の先頭にも残し、混在取得元でも追跡できる。
#[tauri::command]
pub async fn export_collection_epub(
    app: tauri::AppHandle,
    collection_id: String,
    template_name: String,
    output_dir: String,
    compress_options: Option<ImageCompressOptions>,
    skip_missing: Option<bool>,
    writing_mode: Option<String>,
) -> Result<String, String> {
    let state = app.state::<Arc<AppState>>().inner().clone();
    let shelf_state = app
        .state::<Arc<crate::commands::shelf::Shelf>>()
        .inner()
        .clone();
    // 画像の復号と検査は一冊ずつ。まとめての書き出しや、別のコレクションと重ねない。
    let _export_guard = begin_epub_export(&EPUB_EXPORT_STATE, &uuid::Uuid::new_v4().to_string())?;
    let library_snapshot_guard = state.library_gate.clone().read_owned().await;
    let collection_shelf = shelf_state.clone();
    // 本の情報と、収録する回（表紙に選ばれているか・作品・題）と、収録できない回の題。
    let (book, exportable, missing) = tokio::task::spawn_blocking(move || {
        let target = crate::commands::shelf::collection_target(&collection_id)?;
        collection_parts_on_shelf(&*collection_shelf.library()?, target)
    })
    .await
    .map_err(|error| format!("コレクションの読み込みが途中で止まりました: {error}"))??;
    // 欠落は既定では中止だが、利用者が承知のうえで「除外して続行」を選べる。
    // ライブラリから作品を 1 件消しただけでコレクションが永久に書き出せなく
    // なるのを避けるための分岐で、除外した件数は完了メッセージにも残す。
    if !missing.is_empty() && !skip_missing.unwrap_or(false) {
        return Err(format!(
            "本文を収録できない作品が{}件あるため、内容を欠かさず一冊にできません: {}",
            missing.len(),
            missing
                .iter()
                .take(3)
                .cloned()
                .collect::<Vec<_>>()
                .join(" / ")
        ));
    }
    if exportable.is_empty() {
        return Err("保存済みの作品がないため一冊にできません".to_string());
    }
    let total = exportable.len() as u32;
    emit_progress(
        &app,
        &ExportProgress {
            phase: "started".into(),
            work_id: None,
            current_title: book.name.clone(),
            current_index: 0,
            total_count: total,
            message: format!("「{}」を一冊にまとめています", book.name),
        },
    );
    let mut manifests = Vec::with_capacity(exportable.len());
    // 棚の作品の画像は、本を組み終えるまで一時の置き場に置いておく。
    let mut stagings = Vec::new();
    for (index, (chosen_cover, work, member_title)) in exportable.into_iter().enumerate() {
        emit_progress(
            &app,
            &ExportProgress {
                phase: "converting".into(),
                work_id: None,
                current_title: member_title.clone(),
                current_index: (index + 1) as u32,
                total_count: total,
                message: format!("[{}/{}] 「{}」を変換中", index + 1, total, member_title),
            },
        );
        let load_shelf = shelf_state.clone();
        let loaded = tokio::task::spawn_blocking(move || load_work_manifest(&load_shelf, work))
            .await
            .map_err(|error| format!("EPUBの変換が途中で止まりました: {error}"))?;
        let LoadedWork {
            manifest, _staging, ..
        } = loaded.map_err(|error| format!("「{member_title}」を変換できません: {error}"))?;
        stagings.extend(_staging);
        manifests.push((chosen_cover, manifest));
    }
    // 材料はすべて一時の置き場へ写し終えた。本を組むあいだは棚の書き込みを待たせない。
    drop(library_snapshot_guard);
    let manifest = merge_collection_manifests(&book, manifests)?;
    let manager = get_template_manager(&app)?;
    // 取得元固有の情報ページは混在本に合わないため、自動時は共通テンプレート。
    let resolved_template = if template_name == "__auto__" {
        "default".to_string()
    } else {
        template_name
    };
    let contents = manager.load_template_contents(&resolved_template)?;
    let settings = manager.read_settings(&resolved_template);
    let compress = compress_options.unwrap_or_default();
    let output_base = PathBuf::from(&output_dir);
    let destination = output_base.join(collection_output_filename(&book));
    let reported_destination = destination.clone();
    let app_clone = app.clone();
    let title = book.name.clone();
    tokio::task::spawn_blocking(move || {
        let _stagings = stagings;
        std::fs::create_dir_all(&output_base)
            .map_err(|error| format!("出力先を作成できません: {error}"))?;
        let builder = EpubBuilder::new(manifest, contents, settings, compress)
            .with_writing_mode(writing_mode.as_deref());
        let mut issues = Vec::new();
        let valid = build_validate_and_publish(
            &destination,
            |staged_path| builder.build(staged_path),
            |staged_path| validate_and_collect(staged_path, &destination, &mut issues),
        )?;
        report_skipped_images(&builder, &destination, &mut issues);
        for issue in &issues {
            if issue.code == "EPUB-IMAGES-SKIPPED" {
                log::warn!("{}: {}", issue.location, issue.message);
            }
        }
        if valid {
            Ok(())
        } else {
            let detail = issues
                .iter()
                .take(3)
                .map(|issue| format!("{}: {}", issue.code, issue.message))
                .collect::<Vec<_>>()
                .join(" / ");
            Err(format!("生成後のEPUB検証を通過しませんでした: {detail}"))
        }
    })
    .await
    .map_err(|error| format!("EPUBの書き出しが異常終了しました: {error}"))??;
    emit_progress(
        &app_clone,
        &ExportProgress {
            phase: "completed".into(),
            work_id: None,
            current_title: title.clone(),
            current_index: total,
            total_count: total,
            message: if missing.is_empty() {
                format!("「{title}」を一冊のEPUBに書き出しました")
            } else {
                format!(
                    "「{title}」を一冊のEPUBに書き出しました（未保存の{}件は除外）",
                    missing.len()
                )
            },
        },
    );
    Ok(reported_destination.to_string_lossy().to_string())
}

// ============================================================
// サーバーでの書き出し
// ============================================================

/// サーバーが一冊にする物。
pub(crate) enum ShelfBook {
    Work(crate::library::LibraryId),
    Collection(crate::library::LibraryId),
}

pub(crate) struct BookOptions {
    /// 組み込みのテンプレート。`auto` は取得元に合わせる。
    pub template: String,
    pub writing_mode: Option<String>,
    /// 画像を縮小するときの長い辺。
    pub longest_edge: Option<u32>,
}

#[derive(Debug)]
pub(crate) struct BuiltBook {
    pub title: String,
    pub file_name: String,
    /// 本文が無く、入れられなかった作品の数。
    pub missing: u32,
    pub skipped_images: u32,
}

/// 棚の作品かコレクションを、組み込みのテンプレートで一冊にして `destination` に置く。
///
/// 作品を読むたびに `progress` へ済んだ数と全部の数を渡す。`false` が返ったらやめて `None`。
/// 使う側はサーバーなので、コレクションの本文が無い回は断らずに外し、その数を返す。
pub(crate) fn build_shelf_book(
    library: &crate::library::Library,
    target: ShelfBook,
    options: &BookOptions,
    destination: &Path,
    progress: &mut dyn FnMut(u32, u32) -> bool,
) -> Result<Option<BuiltBook>, String> {
    // 作品の画像は、本を組み終えるまで一時の置き場に置いておく。
    let mut stagings = Vec::new();
    let (manifest, source, title, file_name, missing) = match target {
        ShelfBook::Work(work) => {
            if !progress(0, 1) {
                return Ok(None);
            }
            let (manifest, source, title, staging) = load_shelf_manifest(library, work)?;
            stagings.push(staging);
            let file_name = batch_output_filename(&title, &source, &manifest, work);
            (manifest, source, title, file_name, 0)
        }
        ShelfBook::Collection(collection) => {
            let (book, exportable, missing) = collection_parts_on_shelf(library, collection)?;
            let total = exportable.len() as u32;
            let mut manifests = Vec::with_capacity(exportable.len());
            for (index, (chosen_cover, work, _)) in exportable.into_iter().enumerate() {
                if !progress(index as u32, total) {
                    return Ok(None);
                }
                let (manifest, _, _, staging) = load_shelf_manifest(library, work)?;
                stagings.push(staging);
                manifests.push((chosen_cover, manifest));
            }
            let manifest = merge_collection_manifests(&book, manifests)?;
            let file_name = collection_output_filename(&book);
            // 取得元固有の情報ページは混在本に合わないため、自動時は共通テンプレート。
            (
                manifest,
                "default".to_string(),
                book.name,
                file_name,
                missing.len() as u32,
            )
        }
    };
    let template = match options.template.as_str() {
        "auto" if crate::epub::template::BUILTIN_TEMPLATES.contains(&source.as_str()) => &source,
        "auto" => "default",
        chosen => chosen,
    };
    let (contents, settings) = crate::epub::template::load_builtin_template(template)?;
    let compress = ImageCompressOptions {
        enabled: options.longest_edge.is_some(),
        max_width: options.longest_edge,
        max_height: options.longest_edge,
        ..Default::default()
    };
    let builder = EpubBuilder::new(manifest, contents, settings, compress)
        .with_writing_mode(options.writing_mode.as_deref());
    let mut issues = Vec::new();
    let valid = build_validate_and_publish(
        destination,
        |staged| builder.build(staged),
        |staged| validate_and_collect(staged, destination, &mut issues),
    )?;
    if !valid {
        return Err("生成後のEPUB検証を通過しませんでした".to_string());
    }
    Ok(Some(BuiltBook {
        title,
        file_name,
        missing,
        skipped_images: builder.skipped_images().len() as u32,
    }))
}

// ============================================================
// バッチエクスポート
// ============================================================

/// 画像の復号・圧縮と検査は、どちらも1冊あたりの山が大きい。
/// 1冊ずつ実行する。画像の処理は1冊の中で効く所は既に並列で、冊を並列に
/// すると、まとめ書き出しが画面と RAM や CPU を奪い合った。
const MAX_CONCURRENT_EPUB_BUILDS: usize = 1;

/// この起動のあいだに置いた本。出力先は利用者が選ぶので、アプリの管理する場所の外に
/// あることが多い。「EPUBを開く」は、ここに載っている物だけに許す。
static EXPORTED_FILES: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

fn remember_exported(path: &Path) {
    let Ok(canonical) = path.canonicalize() else {
        return;
    };
    let mut files = EXPORTED_FILES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    files.get_or_insert_with(HashSet::new).insert(canonical);
}

/// この起動のあいだに自分で書き出したファイルか。`canonical` は正規化した道筋。
pub(super) fn was_exported(canonical: &Path) -> bool {
    EXPORTED_FILES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .is_some_and(|files| files.contains(canonical))
}

/// 終わった順は並行のためばらつく。結果は頼まれた順に戻し、検査で見つかった点は
/// 全部の本を合わせて上限までにする。
fn collect_batch_results(mut completed: Vec<(u32, ExportedBook)>) -> Vec<ExportedBook> {
    completed.sort_by_key(|(index, _)| *index);
    let mut room = MAX_REPORTED_ISSUES;
    completed
        .into_iter()
        .map(|(_, mut book)| {
            book.issues.truncate(room);
            room -= book.issues.len();
            book
        })
        .collect()
}

struct BatchExportOptions {
    library_gate: Arc<tokio::sync::RwLock<()>>,
    templates_dir: PathBuf,
    template_name: String,
    output_base: PathBuf,
    compress: ImageCompressOptions,
    writing_mode: Option<String>,
}

fn export_batch_item(
    app: &tauri::AppHandle,
    shelf: &crate::commands::shelf::Shelf,
    work_id: EpubWork,
    index: u32,
    total: u32,
    options: &BatchExportOptions,
) -> ExportedBook {
    let title = work_title(shelf, work_id);
    emit_progress(
        app,
        &ExportProgress {
            phase: "converting".into(),
            work_id: Some(work_id),
            current_title: title.clone(),
            current_index: index,
            total_count: total,
            message: format!("[{index}/{total}] 「{title}」を変換中..."),
        },
    );

    let mut issues = Vec::new();
    let result = (|| {
        let LoadedWork {
            manifest,
            source,
            title: loaded_title,
            _staging,
        } = {
            // 読むあいだだけ棚の姿を固定する。書き出しの最後まで握ると、並んだ保存も
            // コレクションの編集も、何百冊が終わるまで進まない。
            let _library_snapshot_guard = options.library_gate.blocking_read();
            load_work_manifest(shelf, work_id)?
        };
        let manager = TemplateManager::new(options.templates_dir.clone());
        let resolved = resolve_template(&manager, &options.template_name, &source);
        let contents = manager.load_template_contents(&resolved)?;
        let settings = manager.read_settings(&resolved);
        let filename = batch_output_filename(&loaded_title, &source, &manifest, work_id);
        let destination = options.output_base.join(filename);
        let builder = EpubBuilder::new(manifest, contents, settings, options.compress.clone())
            .with_writing_mode(options.writing_mode.as_deref());
        let valid = build_validate_and_publish(
            &destination,
            |staged_path| builder.build(staged_path),
            |staged_path| validate_and_collect(staged_path, &destination, &mut issues),
        )?;
        // 置いていった絵は、ログではなく書き出しの結果に出す。挿絵が数枚
        // 落ちても「成功」としか見えなかった。
        report_skipped_images(&builder, &destination, &mut issues);
        Ok::<_, String>((destination, valid))
    })();

    let (status, path, file_size_bytes, error) = match result {
        Ok((destination, true)) => {
            emit_progress(
                app,
                &ExportProgress {
                    phase: "completed".into(),
                    work_id: Some(work_id),
                    current_title: title.clone(),
                    current_index: index,
                    total_count: total,
                    message: format!("[{index}/{total}] 「{title}」完了"),
                },
            );
            remember_exported(&destination);
            let size = std::fs::metadata(&destination).ok().map(|file| file.len());
            let path = destination.to_string_lossy().to_string();
            (ExportedBookStatus::Published, Some(path), size, None)
        }
        Ok((_destination, false)) => {
            emit_progress(
                app,
                &ExportProgress {
                    phase: "failed".into(),
                    work_id: Some(work_id),
                    current_title: title.clone(),
                    current_index: index,
                    total_count: total,
                    message: format!("[{index}/{total}] 「{title}」失敗: EPUB検証エラー"),
                },
            );
            (ExportedBookStatus::Invalid, None, None, None)
        }
        Err(error) => {
            log::error!("EPUB export error (ID {}): {}", work_id, error);
            emit_progress(
                app,
                &ExportProgress {
                    phase: "failed".into(),
                    work_id: Some(work_id),
                    current_title: title.clone(),
                    current_index: index,
                    total_count: total,
                    message: format!("[{index}/{total}] 「{title}」失敗: {error}"),
                },
            );
            (ExportedBookStatus::Failed, None, None, Some(error))
        }
    };

    ExportedBook {
        work_id,
        status,
        path,
        file_size_bytes,
        error,
        issues,
    }
}

/// 選んだ作品を、一件ずつ EPUB にして書き出す。
///
/// **一件の失敗で全体を止めない。** 返る `ExportBatchResult.books` に、一冊ずつの
/// 成否・置いたファイルと容量・書けなかった理由・検査で見つかった点が入る。
/// 命令が成功しても全部の本が出来たとは限らないので、呼び出し側は `status` を見ること。
///
/// `writingMode` で縦書きと横書きを選ぶ。`compressOptions` を省くと画像は
/// そのまま入る。
///
/// 進み具合は `epub-export-progress` で流れる。途中で `cancel_epub_export` を
/// 呼ばれたら、そこまでに出来たものを結果に載せて終える。
#[tauri::command]
pub async fn export_epub_batch(
    app: tauri::AppHandle,
    operation_id: String,
    work_ids: Vec<EpubWork>,
    template_name: String,
    output_dir: String,
    compress_options: Option<ImageCompressOptions>,
    writing_mode: Option<String>,
) -> Result<ExportBatchResult, String> {
    let _export_guard = begin_epub_export(&EPUB_EXPORT_STATE, &operation_id)?;
    let state = app.state::<Arc<AppState>>().inner().clone();
    let shelf = app
        .state::<Arc<crate::commands::shelf::Shelf>>()
        .inner()
        .clone();
    let templates_dir = get_templates_dir(&app)?;
    TemplateManager::new(templates_dir.clone()).initialize_defaults()?;
    let compress = compress_options.unwrap_or_default();
    let output_base = PathBuf::from(&output_dir);
    std::fs::create_dir_all(&output_base).map_err(|e| e.to_string())?;

    let options = Arc::new(BatchExportOptions {
        library_gate: state.library_gate.clone(),
        templates_dir,
        template_name,
        output_base,
        compress,
        writing_mode,
    });
    let work_ids = deduplicate_work_ids(work_ids);
    let total = work_ids.len() as u32;

    emit_progress(
        &app,
        &ExportProgress {
            phase: "started".into(),
            work_id: None,
            current_title: String::new(),
            current_index: 0,
            total_count: total,
            message: format!("{}件のEPUB書き出しを開始", total),
        },
    );

    let mut tasks = tokio::task::JoinSet::new();
    let mut pending = work_ids.into_iter().enumerate();
    let mut completed = Vec::with_capacity(total as usize);
    let mut worker_error = None;
    loop {
        while worker_error.is_none() && tasks.len() < MAX_CONCURRENT_EPUB_BUILDS {
            // 止めると言われたら、そこから先は始めない。
            if epub_export_canceled(&EPUB_EXPORT_STATE, &operation_id) {
                break;
            }
            let Some((index, work_id)) = pending.next() else {
                break;
            };
            let app = app.clone();
            let shelf = shelf.clone();
            let options = options.clone();
            tasks.spawn_blocking(move || {
                let number = (index + 1) as u32;
                (
                    number,
                    export_batch_item(&app, &shelf, work_id, number, total, &options),
                )
            });
        }
        if tasks.is_empty() {
            break;
        }
        match tasks.join_next().await {
            Some(Ok(joined)) => completed.push(joined),
            Some(Err(error)) => {
                // spawn_blocking は JoinSet を捨てても既に走る処理を止められない。
                // 全ワーカーの終了を待ってからガードを解放する。
                worker_error
                    .get_or_insert_with(|| format!("EPUBの書き出しが異常終了しました: {error}"));
            }
            None => break,
        }
    }
    if let Some(error) = worker_error {
        return Err(error);
    }

    let books = collect_batch_results(completed);
    // 一度も試していない作品はキューに残す。止めた結果として棚から
    // 消えてしまっては、中止が「取り下げ」になってしまう。
    let skipped_ids: Vec<EpubWork> = pending.map(|(_, work_id)| work_id).collect();
    // 最後の一冊の完了と中止IPCが競ったとき、未着手がなければ全件完了。
    let canceled =
        epub_export_canceled(&EPUB_EXPORT_STATE, &operation_id) && !skipped_ids.is_empty();
    let published = books
        .iter()
        .filter(|book| book.status == ExportedBookStatus::Published)
        .count();
    let failed = books.len() - published;

    emit_progress(
        &app,
        &ExportProgress {
            phase: if canceled { "canceled" } else { "completed" }.into(),
            work_id: None,
            current_title: String::new(),
            current_index: total,
            total_count: total,
            message: if canceled {
                format!("書き出しを中止しました: {published}件成功, {failed}件失敗（残りはキューに戻します）")
            } else {
                format!("書き出し完了: {published}件成功, {failed}件失敗")
            },
        },
    );

    Ok(ExportBatchResult {
        books,
        canceled,
        skipped_ids,
    })
}

// ============================================================
// テンプレート管理コマンド
// ============================================================

/// 使えるテンプレートの一覧を返す。
///
/// 同梱のものと、利用者が作ったものの両方が並ぶ。
#[tauri::command]
pub async fn list_epub_templates(app: tauri::AppHandle) -> Result<Vec<TemplateInfo>, String> {
    get_template_manager(&app)?.list_templates()
}

/// テンプレートを構成するファイルの一覧を返す。中身は含まない。
///
/// 中身は `read_template_file` で一つずつ取る。
#[tauri::command]
pub async fn get_template_files(
    app: tauri::AppHandle,
    template_name: String,
) -> Result<Vec<TemplateFile>, String> {
    get_template_manager(&app)?.get_template_files(&template_name)
}

/// テンプレートのファイルを一つ、文字列として読む。
///
/// テンプレートに属さない名前を渡したら `Err`。**呼び出し側でパスを組み立てない
/// こと** - 渡すのは `get_template_files` が返した名前だけにする。
#[tauri::command]
pub async fn read_template_file(
    app: tauri::AppHandle,
    template_name: String,
    filename: String,
) -> Result<String, String> {
    get_template_manager(&app)?.read_template_file(&template_name, &filename)
}

/// テンプレートのファイルを一つ書き換える。
///
/// **同梱のテンプレートは変えられない**（`Err`）。直したいときは
/// `create_epub_template` で写しを作ってから、そちらを編集する。
///
/// 書き込む前に構文を確かめる。壊れたテンプレートをそのまま保存させると、
/// 書き出しのときになって初めて失敗し、原因が見えなくなるためである。だから
/// ここでの `Err` は**「保存できなかった」ではなく「直すところがある」を**意味
/// することがある。
#[tauri::command]
pub async fn save_template_file(
    app: tauri::AppHandle,
    template_name: String,
    filename: String,
    content: String,
) -> Result<(), String> {
    get_template_manager(&app)?.save_template_file(&template_name, &filename, &content)
}

/// 写しのファイルを、同梱の中身へ戻す。返るのは戻したあとの中身。
///
/// 利用者の書き換えは失われる。**確かめてから呼ぶこと。**
///
/// 同梱のテンプレートそのものには呼べない（`Err`）。あれは変えられないので、
/// 戻す対象が無い。
#[tauri::command]
pub async fn reset_template_file(
    app: tauri::AppHandle,
    template_name: String,
    filename: String,
) -> Result<String, String> {
    get_template_manager(&app)?.reset_template_file(&template_name, &filename)
}

/// テンプレートを新しく作る。
///
/// `baseTemplate` を渡すと、そのテンプレートを写して始める。同梱のものを直したい
/// ときは、これで写しを作る。
///
/// 同じ名前がすでにあれば `Err`。**同梱と同じ名前も使えない** - 使えてしまうと、
/// どちらが出るかが名前から分からなくなる。
#[tauri::command]
pub async fn create_epub_template(
    app: tauri::AppHandle,
    template_name: String,
    base_template: Option<String>,
) -> Result<(), String> {
    get_template_manager(&app)?.create_template(
        &template_name,
        base_template.as_deref().unwrap_or("default"),
    )
}

/// 写しの名前を変える。
///
/// 同梱のテンプレートには呼べない。新しい名前が既存とぶつかる場合と、同梱と
/// 同じ名前の場合も `Err`。
#[tauri::command]
pub async fn rename_epub_template(
    app: tauri::AppHandle,
    template_name: String,
    next_name: String,
) -> Result<(), String> {
    get_template_manager(&app)?.rename_template(&template_name, &next_name)
}

/// 写しのテンプレートを消す。
///
/// **同梱のものは消せない**（`Err`）。
#[tauri::command]
pub async fn delete_epub_template(
    app: tauri::AppHandle,
    template_name: String,
) -> Result<(), String> {
    get_template_manager(&app)?.delete_template(&template_name)
}

/// テンプレートの設定を保存し、保存後の姿を返す。
///
/// 返り値は送った内容と同じとは限らない。**保存の前に丸められる**ので、画面には
/// 送った値ではなく返り値のほうを反映すること。
///
/// 同梱のテンプレートには呼べない（`Err`）。
#[tauri::command]
pub async fn save_template_settings(
    app: tauri::AppHandle,
    template_name: String,
    settings: TemplateSettings,
) -> Result<TemplateSettings, String> {
    get_template_manager(&app)?.save_settings(&template_name, settings)
}

/// 編集画面が出す、ファイルごとの役割の一覧。
#[tauri::command]
pub async fn list_template_file_kinds() -> Result<Vec<TemplateFileKind>, String> {
    Ok(TEMPLATE_FILES
        .iter()
        .map(|filename| TemplateFileKind {
            filename: filename.to_string(),
            purpose: template_file_purpose(filename).to_string(),
            language: if filename.ends_with(".css.j2") {
                "css".into()
            } else {
                "xml".into()
            },
        })
        .collect())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateFileKind {
    pub filename: String,
    pub purpose: String,
    /// 編集画面の色分け用。
    pub language: String,
}

// ============================================================
// プレビューとデータ辞書
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplatePreview {
    /// プレビューに使った作品。
    pub sample_title: String,
    pub sample_source: String,
    pub sample_work_id: Option<EpubWork>,
    pub css: String,
    pub cover: Option<String>,
    pub info: Option<String>,
    pub page: Option<String>,
    pub nav: String,
    pub opf: String,
    pub ncx: Option<String>,
    /// 描画した文書を整形式かどうか検査した結果。
    pub issues: Vec<EpubValidationIssue>,
    pub fields: Vec<DataField>,
}

/// テンプレートから差し込める値ひとつ。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataField {
    /// テンプレートに書く式 (`core.name` など)。
    pub path: String,
    pub group: String,
    pub label: String,
    pub sample: String,
    /// この作品で値が入っているか。
    pub available: bool,
}

/// 保存していない書きかけ。見本にだけ重ね、ファイルには書かない。
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TemplateDraft {
    /// ファイル名と中身。書き換えていないファイルは入れない。
    pub files: HashMap<String, String>,
    pub settings: Option<TemplateSettings>,
}

/// テンプレートの仕上がりを、書き出さずに見せる。
///
/// `workId` を渡すとその作品で、省くと**同梱の見本**で組む。テンプレートを
/// 直しながら確かめる用途なので、ライブラリが空でも使える。
///
/// 読んでいる間、ライブラリの姿を固定する（書き換えの途中を写さない）。
#[tauri::command]
pub async fn preview_epub_template(
    app: tauri::AppHandle,
    template_name: String,
    work_id: Option<EpubWork>,
    writing_mode: Option<String>,
    draft: Option<TemplateDraft>,
) -> Result<TemplatePreview, String> {
    let state = app.state::<Arc<AppState>>().inner().clone();
    let shelf = app
        .state::<Arc<crate::commands::shelf::Shelf>>()
        .inner()
        .clone();
    let library_snapshot_guard = state.library_gate.clone().read_owned().await;
    let tm = get_template_manager(&app)?;

    // 棚の作品の画像は、見本を組み終えるまで一時の置き場に置いておく。
    let mut _staging = None;
    let (manifest, source, title, resolved_id) = match work_id {
        Some(id) => {
            let loaded = tokio::task::spawn_blocking(move || load_work_manifest(&shelf, id))
                .await
                .map_err(|error| format!("EPUBのプレビューが途中で止まりました: {error}"))??;
            _staging = loaded._staging;
            (loaded.manifest, loaded.source, loaded.title, Some(id))
        }
        None => {
            let manifest = sample_manifest();
            (
                manifest,
                "sample".to_string(),
                "見本の作品".to_string(),
                None,
            )
        }
    };

    drop(library_snapshot_guard);

    let template_name = resolve_template(&tm, &template_name, &source);
    let draft = draft.unwrap_or_default();
    let contents = tm.load_draft_contents(&template_name, &draft.files)?;
    let settings = match draft.settings {
        Some(settings) => tm.draft_settings(&template_name, settings),
        None => tm.read_settings(&template_name),
    };
    let renderer = EpubRenderer::new(contents, settings.clone());

    // 画像はプレビューの中で完結させたいので、その場でデータ URI に変える。
    let cover_uri = manifest
        .content
        .cover_image
        .as_ref()
        .and_then(|image| thumbnail_data_uri(Path::new(&image.local_path)))
        .or_else(|| resolved_id.is_none().then(sample_cover_uri));

    let css = format!(
        "{}{}",
        renderer.render_style(&manifest)?,
        crate::epub::builder::writing_mode_css(writing_mode.as_deref())
    );
    let cover = match (&cover_uri, settings.include_cover_page) {
        (Some(uri), true) => Some(renderer.render_cover_page(&manifest, uri, 0, 0)?),
        _ => None,
    };
    let info = settings
        .include_info_page
        .then(|| renderer.render_info_page(&manifest, cover_uri.as_deref()))
        .transpose()?;

    let page = match manifest.content.pages.first() {
        Some(first) => {
            let html = preview_page_html(first, &manifest);
            Some(renderer.render_page(&manifest, first, &html)?)
        }
        None => None,
    };

    let entries = crate::epub::builder::nav_entries(&manifest, &settings);
    let nav = renderer.render_nav(
        &manifest,
        &entries,
        cover.is_some(),
        crate::epub::builder::first_page_href(&manifest).as_deref(),
    )?;
    let ncx = settings
        .include_ncx
        .then(|| renderer.render_ncx(&manifest, &entries, &manifest.core.id_))
        .transpose()?;
    let opf = renderer.render_content_opf(
        &manifest,
        &[],
        &[],
        cover_uri.as_ref().map(|_| "cover-image"),
        &crate::epub::meta::to_utc_timestamp(&manifest.core.date_published)
            .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_string()),
        crate::epub::meta::to_utc_timestamp(&manifest.core.date_published).as_deref(),
    )?;

    // 描いたそばから整形式かどうかを見る。テンプレートの書き間違いは
    // 書き出してからではなく、編集している最中に分かるのが望ましい。
    let mut issues = Vec::new();
    for (name, document) in [
        ("cover_page.xhtml.j2", cover.as_deref()),
        ("info_page.xhtml.j2", info.as_deref()),
        ("page_wrapper.xhtml.j2", page.as_deref()),
        ("nav.xhtml.j2", Some(nav.as_str())),
        ("toc.ncx.j2", ncx.as_deref()),
        ("content.opf.j2", Some(opf.as_str())),
    ] {
        let Some(document) = document else { continue };
        if let Err(error) = validate::check_well_formed(document) {
            issues.push(EpubValidationIssue::error(
                "TEMPLATE-NOT-WELL-FORMED",
                name,
                format!("整形式ではない出力になります: {}", error),
            ));
        }
    }

    Ok(TemplatePreview {
        sample_title: title,
        sample_source: source,
        sample_work_id: resolved_id,
        css,
        cover,
        info,
        page,
        nav,
        opf,
        ncx,
        issues,
        fields: describe_manifest(&manifest),
    })
}

/// プレビュー用の本文。挿絵はデータ URI に置き換え、長すぎる本文は切り詰める。
fn preview_page_html(page: &EpubPage, manifest: &EpubManifest) -> String {
    let keys: Vec<Vec<String>> = manifest
        .content
        .illustrations
        .iter()
        .map(|image| {
            let stem = Path::new(&image.local_path)
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or_default();
            let mut keys = crate::epub::builder::reference_keys(stem, false);
            keys.push(image.id.clone());
            keys
        })
        .collect();
    let html = crate::epub::xhtml::sanitize_fragment_with(&page.html_content, &mut |src| {
        let stem = Path::new(src.rsplit('/').next().unwrap_or(src))
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_string();
        let matched = crate::epub::builder::referenced_image(keys.iter().map(Vec::as_slice), &stem)
            .and_then(|index| {
                thumbnail_data_uri(Path::new(&manifest.content.illustrations[index].local_path))
            });
        match matched {
            Some(uri) => crate::epub::xhtml::ImageRef::Keep(uri),
            None => crate::epub::xhtml::ImageRef::Drop,
        }
    });
    // 一画面ぶん見えれば足りる。全文を渡すと編集のたびに重くなる。
    if html.chars().count() > 6000 {
        let truncated: String = html.chars().take(6000).collect();
        return crate::epub::xhtml::sanitize_fragment(&truncated);
    }
    html
}

/// プレビューに埋める小さな画像。
fn thumbnail_data_uri(path: &Path) -> Option<String> {
    use base64::Engine;
    let image = image::ImageReader::open(path).ok()?.decode().ok()?;
    let thumbnail = image.thumbnail(480, 720);
    let mut buffer = std::io::Cursor::new(Vec::new());
    thumbnail
        .write_to(&mut buffer, image::ImageFormat::Jpeg)
        .ok()?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(buffer.into_inner());
    Some(format!("data:image/jpeg;base64,{}", encoded))
}

// ============================================================
// データ辞書
// ============================================================

/// テンプレートに書ける値の一覧を、実際の中身つきで作る。
///
/// 一覧を手で持つと、抽出側が増えたときに必ず食い違う。中間形式そのものから
/// 起こすことで、「取り出せるもの」と「差し込めるもの」を常に一致させる。
fn describe_manifest(manifest: &EpubManifest) -> Vec<DataField> {
    let Ok(value) = serde_json::to_value(manifest) else {
        return Vec::new();
    };
    let mut fields = Vec::new();
    walk_value(&value, "", "", &mut fields);
    fields.sort_by(|a, b| a.group.cmp(&b.group).then(a.path.cmp(&b.path)));
    fields
}

fn walk_value(value: &serde_json::Value, path: &str, group: &str, out: &mut Vec<DataField>) {
    // 入れ子は 3 段まで。それより深いものはテンプレートから触る対象ではない。
    if path.matches('.').count() > 3 {
        return;
    }
    match value {
        serde_json::Value::Object(map) => {
            for (key, child) in map {
                let next = if path.is_empty() {
                    key.clone()
                } else {
                    format!("{}.{}", path, key)
                };
                let group = if group.is_empty() {
                    key.as_str()
                } else {
                    group
                };
                walk_value(child, &next, group, out);
            }
        }
        serde_json::Value::Array(items) => {
            out.push(DataField {
                label: format!("{}（{}件）", field_label(path), items.len()),
                sample: if items.is_empty() {
                    "（空）".into()
                } else {
                    format!("{}件", items.len())
                },
                available: !items.is_empty(),
                group: group.to_string(),
                path: path.to_string(),
            });
            if let Some(first) = items.first() {
                walk_value(first, &format!("{}[0]", path), group, out);
            }
        }
        serde_json::Value::Null => out.push(DataField {
            label: field_label(path),
            sample: "（なし）".into(),
            available: false,
            group: group.to_string(),
            path: path.to_string(),
        }),
        other => {
            let text = match other {
                serde_json::Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            let sample: String = text.chars().take(120).collect();
            out.push(DataField {
                label: field_label(path),
                available: !sample.trim().is_empty(),
                sample: if sample.trim().is_empty() {
                    "（空）".into()
                } else {
                    sample
                },
                group: group.to_string(),
                path: path.to_string(),
            });
        }
    }
}

fn field_label(path: &str) -> String {
    let known = match path {
        "core.name" => "作品タイトル",
        "core.id_" => "識別子 (URN)",
        "core.author.name" => "作者名",
        "core.author.id" => "作者ID",
        "core.author.account" => "アカウント名",
        "core.author.url" => "作者ページURL",
        "core.author.iconUrl" => "作者アイコンURL",
        "core.description" => "紹介文 (XHTML)",
        "core.descriptionText" => "紹介文 (テキスト)",
        "core.keywords" => "タグ名の一覧",
        "core.tags" => "タグ (英訳つき)",
        "core.datePublished" => "公開日時",
        "core.dateModified" => "更新日時",
        "core.mainEntityOfPage" => "配信元URL",
        "core.isPartOf.name" => "シリーズ名",
        "core.isPartOf.order" => "シリーズ内の話数",
        "core.isPartOf.url" => "シリーズURL",
        "core.language" => "言語",
        "core.publisher" => "配信元",
        "provider.source" => "取得元 (pixiv / fanbox)",
        "provider.novelId" => "pixiv 小説ID",
        "provider.novel_id" => "pixiv 小説ID",
        "provider.post_id" => "FANBOX 投稿ID",
        "provider.series_id" => "シリーズID",
        "provider.postType" => "投稿種別",
        "stats.textLength" => "文字数",
        "stats.pageCount" => "ページ数",
        "stats.chapterCount" => "章の数",
        "stats.imageCount" => "画像点数",
        "stats.attachmentCount" => "添付ファイル数",
        "stats.likeCount" => "いいね / ブックマーク",
        "stats.commentCount" => "コメント数",
        "stats.feeRequired" => "必要な支援額",
        "stats.adult" => "年齢制限",
        "content.pages" => "本文ページ",
        "content.illustrations" => "挿絵",
        "content.attachments" => "添付ファイル",
        "content.cover_image" => "表紙画像",
        "content.text_length" => "文字数",
        _ => "",
    };
    if !known.is_empty() {
        return known.to_string();
    }
    path.rsplit('.').next().unwrap_or(path).to_string()
}

/// 同梱の見本の表紙。無いと、表紙を作る設定でも見本に表紙が出ない。
fn sample_cover_uri() -> String {
    use base64::Engine;
    let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="680" viewBox="0 0 480 680"><rect width="480" height="680" fill="#dfe7ee"/><text x="240" y="330" font-size="40" text-anchor="middle" fill="#3b4a59">雨と硝子</text><text x="240" y="380" font-size="20" text-anchor="middle" fill="#5d6b78">見本 作者</text></svg>"##;
    format!(
        "data:image/svg+xml;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(svg)
    )
}

/// 作品を選ばずにテンプレートを見比べるための見本。
fn sample_manifest() -> EpubManifest {
    let pages = vec![EpubPage {
        title: Some("第一章 はじまり".into()),
        html_content: "<h2 id=\"chapter-001\">第一章 はじまり</h2>\n<p>雨の匂いがした。<ruby>硝子<rp>(</rp><rt>ガラス</rt><rp>)</rp></ruby>越しの街は、いつもより遠く見える。</p>\n<p class=\"blank-line\"><br /></p>\n<p>「行こうか」と、彼女は言った。</p>".into(),
        order: 1,
        chapters: vec![EpubChapter {
            id: "chapter-001".into(),
            title: "第一章 はじまり".into(),
        }],
        part: 0,
    }];
    EpubManifest {
        core: EpubCore {
            id_: "urn:uuid:00000000-0000-4000-8000-000000000000".into(),
            name: "見本の作品 ― 雨と硝子".into(),
            author: EpubAuthor {
                name: "見本 作者".into(),
                id: "0".into(),
                account: Some("sample".into()),
                url: Some("https://www.pixiv.net/users/0".into()),
                icon_url: None,
            },
            description: Some("<p>テンプレートの見え方を確かめるための紹介文です。</p>".into()),
            description_text: Some("テンプレートの見え方を確かめるための紹介文です。".into()),
            keywords: vec!["見本".into(), "テンプレート".into()],
            tags: vec![
                EpubTag {
                    name: "見本".into(),
                    translated: Some("sample".into()),
                },
                EpubTag {
                    name: "テンプレート".into(),
                    translated: None,
                },
            ],
            date_published: "2024-04-01T09:00:00+09:00".into(),
            date_modified: Some("2024-05-02T12:00:00+09:00".into()),
            main_entity_of_page: "https://www.pixiv.net/novel/show.php?id=0".into(),
            is_part_of: Some(EpubSeries {
                name: "見本のシリーズ".into(),
                order: Some(2),
                id: Some("0".into()),
                url: Some("https://www.pixiv.net/novel/series/0".into()),
            }),
            language: "ja".into(),
            publisher: "pixiv".into(),
        },
        provider: ProviderData {
            source: "sample".into(),
            novel_id: Some("0".into()),
            post_id: None,
            series_id: Some("0".into()),
            post_type: None,
        },
        content: EpubContent {
            pages,
            cover_image: None,
            illustrations: Vec::new(),
            attachments: Vec::new(),
            text_length: 1234,
        },
        stats: EpubStats {
            text_length: 1234,
            page_count: 1,
            chapter_count: 1,
            image_count: 0,
            attachment_count: 0,
            like_count: Some(321),
            comment_count: Some(12),
            fee_required: None,
            adult: false,
        },
    }
}

// ============================================================
// 検証
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epub_export_cancellation_belongs_to_one_active_batch() {
        let state = parking_lot::Mutex::new(EpubExportState::default());
        let first = begin_epub_export(&state, "first").unwrap();
        assert!(
            begin_epub_export(&state, "second").is_err(),
            "a second batch must wait"
        );
        request_epub_export_cancel(&state, "first").unwrap();
        assert!(epub_export_canceled(&state, "first"));
        assert!(
            begin_epub_export(&state, "second").is_err(),
            "cancellation must not unlock the batch"
        );
        drop(first);
        let _second = begin_epub_export(&state, "second").unwrap();
        assert!(!epub_export_canceled(&state, "second"));
    }

    #[test]
    fn cancel_before_start_is_applied_only_to_the_matching_export() {
        let state = parking_lot::Mutex::new(EpubExportState::default());
        request_epub_export_cancel(&state, "later").unwrap();
        let first = begin_epub_export(&state, "first").unwrap();
        assert!(!epub_export_canceled(&state, "first"));
        drop(first);

        let canceled = begin_epub_export(&state, "later").unwrap();
        assert!(epub_export_canceled(&state, "later"));
        drop(canceled);

        let restarted = begin_epub_export(&state, "restarted").unwrap();
        assert!(!epub_export_canceled(&state, "restarted"));
        drop(restarted);
        assert!(begin_epub_export(&state, "").is_err());
        assert!(request_epub_export_cancel(&state, "").is_err());
    }

    /// 束ねた本の中で、ページ内移動が自分の作品を指し続けること。
    ///
    /// 作品ごとに焼き込まれた番号のままだと、2 作目の「2ページへ」が
    /// 1 作目の 2 ページ目を開く。行き先はあるのに別の作品なので、
    /// 検証では捕まらない種類の壊れ方をする。
    #[test]
    fn page_jumps_follow_their_work_when_books_are_bound_together() {
        let html = r#"<p><a href="page_002.xhtml">2ページへ</a></p>"#;
        let mapping = HashMap::from([(1u32, 6u32), (2, 7)]);
        assert_eq!(
            remap_page_jump_targets(html, &mapping),
            r#"<p><a href="page_007.xhtml">2ページへ</a></p>"#
        );
        // 対応表に無い番号は書き換えない。別の作品を指すより、そこで止まる。
        assert_eq!(
            remap_page_jump_targets(r#"<a href="page_009.xhtml">9</a>"#, &mapping),
            r#"<a href="page_009.xhtml">9</a>"#
        );
        // 割られたページの続きも、元のページの行き先へ読み替える。
        assert_eq!(
            remap_page_jump_targets(r#"<a href="page_002_2.xhtml">2</a>"#, &mapping),
            r#"<a href="page_007.xhtml">2</a>"#
        );
        // 画像や章のリンクには触れない。
        let other = r##"<img src="../images/w0001-img0001.jpg" /><a href="#chapter-001">章</a>"##;
        assert_eq!(remap_page_jump_targets(other, &mapping), other);
    }

    #[test]
    fn the_data_dictionary_covers_everything_a_template_can_place() {
        let fields = describe_manifest(&sample_manifest());
        let paths: Vec<&str> = fields.iter().map(|field| field.path.as_str()).collect();
        for expected in [
            "core.name",
            "core.author.name",
            "core.isPartOf.name",
            "core.tags",
            "stats.textLength",
            "stats.likeCount",
            "content.pages",
            "provider.source",
        ] {
            assert!(paths.contains(&expected), "{expected} が一覧にありません");
        }
        let title = fields
            .iter()
            .find(|field| field.path == "core.name")
            .unwrap();
        assert_eq!(title.label, "作品タイトル");
        assert!(title.available);
        assert_eq!(title.group, "core");

        // 値の無い項目は「差し込めるが今は空」と分かるように残す。
        let cover = fields
            .iter()
            .find(|field| field.path == "content.cover_image")
            .unwrap();
        assert!(!cover.available);
    }

    #[test]
    fn batch_filenames_keep_provider_ids_and_do_not_collide_on_equal_titles() {
        let pixiv = sample_manifest();
        let pixiv_name =
            batch_output_filename("同じ/題名", "pixiv", &pixiv, EpubWork::from_u128(10));
        assert_eq!(pixiv_name, "同じ_題名 [pixiv-0].epub");

        let mut fanbox = sample_manifest();
        fanbox.provider.novel_id = None;
        fanbox.provider.post_id = Some("99".into());
        let fanbox_name =
            batch_output_filename("同じ/題名", "fanbox", &fanbox, EpubWork::from_u128(11));
        assert_eq!(fanbox_name, "同じ_題名 [fanbox-99].epub");
        assert_ne!(pixiv_name, fanbox_name);

        let long_name =
            batch_output_filename(&"あ".repeat(300), "pixiv", &pixiv, EpubWork::from_u128(10));
        assert!(long_name.ends_with(" [pixiv-0].epub"));
        assert_eq!(long_name.trim_end_matches(".epub").chars().count(), 120);
    }

    #[test]
    fn duplicate_batch_ids_are_removed_without_reordering() {
        assert_eq!(
            deduplicate_work_ids([7, 3, 7, 9, 3, 11].map(EpubWork::from_u128).to_vec()),
            [7, 3, 9, 11].map(EpubWork::from_u128).to_vec()
        );
    }

    #[test]
    fn collection_merge_namespaces_chapters_and_preserves_work_order() {
        let mut first = sample_manifest();
        first.core.name = "前編".into();
        first.core.author.name = "作者A".into();
        first.content.illustrations.push(EpubImage {
            id: "image-0".into(),
            local_path: "C:/missing/first/image.png".into(),
            mime_type: "image/png".into(),
            alt_text: Some("前編の挿絵".into()),
            caption: None,
            width: None,
            height: None,
        });
        first.content.pages[0]
            .html_content
            .push_str(r#"<img src="image.png" alt="前編の挿絵">"#);
        let mut second = sample_manifest();
        second.core.name = "後編".into();
        second.core.author.name = "作者B".into();
        second.content.illustrations.push(EpubImage {
            id: "image-0".into(),
            local_path: "C:/missing/second/image.png".into(),
            mime_type: "image/png".into(),
            alt_text: Some("後編の挿絵".into()),
            caption: None,
            width: None,
            height: None,
        });
        second.content.pages[0]
            .html_content
            .push_str(r#"<img src="image.png" alt="後編の挿絵">"#);
        let collection = CollectionBook {
            id: "collection-test".into(),
            name: "前後編まとめ".into(),
            description: Some("二作品を読む順に収録".into()),
            revision: 3,
        };
        let merged =
            merge_collection_manifests(&collection, vec![(false, first), (false, second)]).unwrap();
        assert_eq!(merged.core.name, "前後編まとめ");
        assert_eq!(merged.core.author.name, "複数作者");
        assert_eq!(merged.content.pages.len(), 2);
        assert_eq!(merged.content.pages[0].title.as_deref(), Some("前編"));
        assert_eq!(merged.content.pages[1].title.as_deref(), Some("後編"));
        assert_eq!(merged.content.pages[0].order, 1);
        assert_eq!(merged.content.pages[1].order, 2);
        assert_ne!(
            merged.content.pages[0].chapters[0].id,
            merged.content.pages[1].chapters[0].id
        );
        assert_eq!(merged.content.illustrations[0].id, "w0001-img0001");
        assert_eq!(merged.content.illustrations[1].id, "w0002-img0001");
        assert!(merged.content.pages[0]
            .html_content
            .contains("src=\"w0001-img0001\""));
        assert!(merged.content.pages[1]
            .html_content
            .contains("src=\"w0002-img0001\""));
        assert!(merged.content.pages[0]
            .html_content
            .contains("class=\"collection-work-heading\""));

        let dir = atomic_test_dir("collection-merge");
        let templates = dir.join("templates");
        let manager = TemplateManager::new(templates);
        manager.initialize_defaults().unwrap();
        let contents = manager.load_template_contents("default").unwrap();
        let settings = manager.read_settings("default");
        let output = dir.join("collection.epub");
        EpubBuilder::new(merged, contents, settings, ImageCompressOptions::default())
            .build(&output)
            .unwrap();
        let report = validate::validate_epub(&output).unwrap();
        assert!(report.valid, "{:?}", report.issues);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn atomic_test_dir(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "piep_epub_atomic_{label}_{}_{:016x}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&path).expect("test directory");
        path
    }

    #[test]
    fn a_failed_build_never_truncates_an_existing_output() {
        let dir = atomic_test_dir("failure");
        let destination = dir.join("existing.epub");
        std::fs::write(&destination, b"known-good").unwrap();

        let result = build_validate_and_publish(
            &destination,
            |staged| {
                std::fs::write(staged, b"partial").unwrap();
                Err("injected build failure".into())
            },
            |_| true,
        );

        assert!(result.is_err());
        assert_eq!(std::fs::read(&destination).unwrap(), b"known-good");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn invalid_staged_epub_is_not_published() {
        let dir = atomic_test_dir("invalid");
        let destination = dir.join("existing.epub");
        std::fs::write(&destination, b"known-good").unwrap();
        let published = build_validate_and_publish(
            &destination,
            |staged| std::fs::write(staged, b"invalid").map_err(|error| error.to_string()),
            |_| false,
        )
        .unwrap();
        assert!(!published);
        assert_eq!(std::fs::read(&destination).unwrap(), b"known-good");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn batch_results_follow_the_requested_order_and_share_one_issue_limit() {
        let book = |id: u128, issues: usize| ExportedBook {
            work_id: EpubWork::from_u128(id),
            status: ExportedBookStatus::Published,
            path: None,
            file_size_bytes: None,
            error: None,
            issues: vec![EpubValidationIssue::error("TEST", "content.opf", "x"); issues],
        };
        let books = collect_batch_results(vec![
            (3, book(3, 5)),
            (1, book(1, MAX_REPORTED_ISSUES - 2)),
            (2, book(2, 9)),
        ]);
        let ids: Vec<_> = books.iter().map(|book| book.work_id).collect();
        assert_eq!(ids, [1, 2, 3].map(EpubWork::from_u128));
        let counts: Vec<_> = books.iter().map(|book| book.issues.len()).collect();
        assert_eq!(counts, [MAX_REPORTED_ISSUES - 2, 2, 0]);
    }

    #[test]
    fn only_files_exported_by_this_run_are_remembered() {
        let dir = atomic_test_dir("remember");
        let mine = dir.join("mine.epub");
        let other = dir.join("other.epub");
        std::fs::write(&mine, b"book").unwrap();
        std::fs::write(&other, b"book").unwrap();
        remember_exported(&mine);
        assert!(was_exported(&mine.canonicalize().unwrap()));
        assert!(!was_exported(&other.canonicalize().unwrap()));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn valid_staged_epub_replaces_the_destination() {
        let dir = atomic_test_dir("success");
        let destination = dir.join("existing.epub");
        std::fs::write(&destination, b"old").unwrap();
        let published = build_validate_and_publish(
            &destination,
            |staged| std::fs::write(staged, b"new").map_err(|error| error.to_string()),
            |_| true,
        )
        .unwrap();
        assert!(published);
        assert_eq!(std::fs::read(&destination).unwrap(), b"new");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
