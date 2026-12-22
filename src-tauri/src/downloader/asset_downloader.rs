use crate::fetch_workdirs::WorkDir;
use piep_storage::filename::sanitize_filename;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::fs::{self, File};
use tokio::io::AsyncWriteExt;
use tokio::task::JoinSet;

pub(crate) const MAX_ASSET_DOWNLOAD_BYTES: u64 = 256 * 1024 * 1024;
pub(crate) const MAX_PROFILE_IMAGE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_ASSET_IMAGE_PIXELS: u64 = 100_000_000;

/// アセットダウンロード対象
#[derive(Debug, Clone)]
pub struct DownloadTarget {
    pub url: String,
    pub sub_folder: &'static str, // "illustrations", "files", "cover"
    pub filename: String,
}

/// URLからクエリパラメータを排除した上で、安全に拡張子を抽出する
pub fn extract_extension(url: &str, default: &str) -> String {
    let path_part = url.split('?').next().unwrap_or(url);
    let filename = path_part.split('/').next_back().unwrap_or("");
    if let Some(pos) = filename.rfind('.') {
        let ext = &filename[pos + 1..];
        if !ext.is_empty() && ext.len() <= 5 && ext.chars().all(|c| c.is_alphanumeric()) {
            return ext.to_lowercase();
        }
    }
    default.to_string()
}

/// FANBOX の添付ファイルの保存名。
///
/// 名前は creator が付けるもので、一つの投稿に同名の添付が二つあることが
/// 実際にある。名前だけで決めると保存先がぶつかり、二つ目が一つ目の中身に
/// すり替わったまま何事もなく保存が終わる - 開くまで誰も気付けない。
/// 投稿内で一意な id を必ず添えて、ぶつかりようのない名前にする。
fn fanbox_file_filename(file: &Value) -> String {
    let name = file.get("name").and_then(|v| v.as_str()).unwrap_or("file");
    let url = file.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let ext = extract_extension(url, "bin");
    let key = file
        .get("id")
        .and_then(|v| {
            v.as_str()
                .map(str::to_string)
                .or_else(|| v.as_i64().map(|n| n.to_string()))
        })
        // id を持たない形で返ってきたときは URL から作る。名前が同じでも
        // URL が違えば別物になり、同じ添付なら何度呼んでも同じ名前になる。
        .unwrap_or_else(|| short_url_digest(url));
    sanitize_filename(&format!("{name}_{key}.{ext}"))
}

/// FANBOX の添付の、今の保存名から以前の保存名（取得元の ID を付ける前の `名前.拡張子`）へ。
/// 以前の名前で持っている版を、同じ添付を持つものとして扱うのに使う。
pub fn fanbox_former_file_names(data: &Value) -> HashMap<String, String> {
    let data = crate::fanbox_api::payload::post_or_self(data);
    let Some(body) = data.get("body") else {
        return HashMap::new();
    };
    body.get("fileMap")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|map| map.values())
        .chain(
            body.get("files")
                .and_then(Value::as_array)
                .into_iter()
                .flatten(),
        )
        .map(|file| {
            let name = file.get("name").and_then(|v| v.as_str()).unwrap_or("file");
            let url = file.get("url").and_then(|v| v.as_str()).unwrap_or("");
            let former = format!("{name}.{}", extract_extension(url, "bin"));
            (fanbox_file_filename(file), sanitize_filename(&former))
        })
        .collect()
}

/// FANBOX の画像の保存名。id は投稿内で一意なので、そのまま使える。
fn fanbox_image_filename(image: &Value) -> String {
    let id = image.get("id").and_then(|v| v.as_str()).unwrap_or("image");
    let url = image
        .get("originalUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    sanitize_filename(&format!("{}.{}", id, extract_extension(url, "jpg")))
}

/// URL を短く畳んだ識別子。名前の衝突を解くためだけに使う。
fn short_url_digest(url: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(url.as_bytes());
    digest[..6]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Authentication is supplied manually rather than through a cookie jar, so
/// it must never follow an arbitrary asset URL from post JSON. Keep this list
/// exact: creator subdomains and lookalike suffixes are not authentication
/// endpoints and do not need the account session.
fn may_send_fanbox_cookie(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    parsed.scheme() == "https"
        && parsed.port_or_known_default() == Some(443)
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && matches!(
            parsed.host_str(),
            Some("api.fanbox.cc" | "www.fanbox.cc" | "downloads.fanbox.cc")
        )
}

/// 同じ配信元でのパスの変更だけをたどる。認証付きの要求も別のホストへ転送しない。
pub(crate) fn asset_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() <= 5
            && attempt.previous().first().is_some_and(|first| {
                attempt.url().origin() == first.origin()
                    && attempt.url().username().is_empty()
                    && attempt.url().password().is_none()
            })
        {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}

fn intended_as_image(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|extension| extension.to_str())
            .map(|extension| extension.to_ascii_lowercase())
            .as_deref(),
        Some("jpg" | "jpeg" | "png" | "webp" | "gif")
    )
}

pub(crate) fn validate_asset_file(
    path: &Path,
    intended_path: &Path,
    max_bytes: u64,
    require_image: bool,
) -> Result<u64, String> {
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| format!("Failed to inspect asset file: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.file_type().is_file() {
        return Err("画像・添付が通常のファイルではありません".to_string());
    }
    let bytes = metadata.len();
    if bytes == 0 {
        return Err("画像・添付のファイルが空です".to_string());
    }
    if bytes > max_bytes {
        return Err(format!(
            "画像・添付が大きすぎます（{bytes} バイト、上限 {max_bytes}）"
        ));
    }

    if require_image || intended_as_image(intended_path) {
        let reader = image::ImageReader::open(path)
            .map_err(|error| format!("Asset image cannot be opened: {error}"))?
            .with_guessed_format()
            .map_err(|error| format!("Asset image format cannot be detected: {error}"))?;
        let (width, height) = reader
            .into_dimensions()
            .map_err(|error| format!("Asset image header is invalid: {error}"))?;
        let pixels = u64::from(width)
            .checked_mul(u64::from(height))
            .ok_or_else(|| "画像の寸法が大きすぎます".to_string())?;
        if width == 0 || height == 0 || pixels > MAX_ASSET_IMAGE_PIXELS {
            return Err(format!("画像の寸法が大きすぎます（{width}x{height}）"));
        }
    }

    Ok(bytes)
}

async fn asset_file_is_valid(
    path: &Path,
    intended_path: &Path,
    max_bytes: u64,
    require_image: bool,
) -> bool {
    let path = path.to_path_buf();
    let intended_path = intended_path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        validate_asset_file(&path, &intended_path, max_bytes, require_image).is_ok()
    })
    .await
    .unwrap_or(false)
}

struct PendingAssetFile {
    path: PathBuf,
    file: Option<File>,
    published: bool,
}

impl Drop for PendingAssetFile {
    fn drop(&mut self) {
        // Close the handle before removal so cancellation and panic cleanup also
        // works on Windows, where an open file cannot normally be deleted.
        self.file.take();
        if !self.published {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

async fn create_unique_part_file(destination: &Path) -> Result<PendingAssetFile, String> {
    let parent = destination
        .parent()
        .ok_or_else(|| "画像・添付の保存先が正しくありません".to_string())?;
    // 保存名が上限まで長くても、同じフォルダーに一時ファイルを作れるようにする。
    for _ in 0..16 {
        let part_path = parent.join(format!(".asset.{:016x}.part", rand::random::<u64>()));
        match File::options()
            .create_new(true)
            .write(true)
            .open(&part_path)
            .await
        {
            Ok(file) => {
                return Ok(PendingAssetFile {
                    path: part_path,
                    file: Some(file),
                    published: false,
                })
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("Failed to create asset part file: {error}")),
        }
    }
    Err("Failed to allocate a unique asset part file".to_string())
}

/// Streams a response into a unique file beside the destination and publishes
/// it with one rename only after size and format validation succeeds.
pub(crate) async fn save_response_atomically(
    mut response: reqwest::Response,
    destination: &Path,
    max_bytes: u64,
    require_image: bool,
) -> Result<u64, String> {
    let declared_length = response.content_length();
    if let Some(content_length) = declared_length {
        if content_length > max_bytes {
            return Err(format!(
                "Remote asset is too large: {content_length} bytes (limit {max_bytes})"
            ));
        }
    }

    let mut pending = create_unique_part_file(destination).await?;
    let part_path = pending.path.clone();
    let result =
        async {
            let mut written = 0u64;
            while let Some(chunk) = response.chunk().await.map_err(|error| {
                format!("Streaming chunk error: {}", asset_network_reason(&error))
            })? {
                written = written
                    .checked_add(chunk.len() as u64)
                    .ok_or_else(|| "取得した画像・添付が大きすぎます".to_string())?;
                if written > max_bytes {
                    return Err(format!("Remote asset exceeded the {max_bytes} byte limit"));
                }
                pending
                    .file
                    .as_mut()
                    .ok_or_else(|| "画像・添付の書き込みが途中で閉じました".to_string())?
                    .write_all(&chunk)
                    .await
                    .map_err(|error| format!("Disk write error: {error}"))?;
            }
            // 相手が申告した長さに、実際に届いた長さが届いているか。
            //
            // HTTP/1.1 の枠組みが崩れた切断は hyper が先に失敗として上げるので、
            // ここは最後の砦にあたる - 間に立つプロキシや CDN が「短いのに
            // 完結した」応答を返す経路が残る。多い側を咎めないのは、将来 gzip の
            // 自動展開を有効にしたときに、展開後の長さと圧縮時の申告を突き合わせて
            // 正しい保存を弾かないため。足りない側だけが、壊れた作品を生む。
            if let Some(expected) = declared_length {
                if written < expected {
                    return Err(format!(
                        "Remote asset was truncated: {written} of {expected} bytes arrived"
                    ));
                }
            }
            let file = pending
                .file
                .as_mut()
                .ok_or_else(|| "画像・添付の書き込みが途中で閉じました".to_string())?;
            file.flush()
                .await
                .map_err(|error| format!("Flush error: {error}"))?;
            file.sync_all()
                .await
                .map_err(|error| format!("File sync error: {error}"))?;
            pending.file.take();

            let validation_path = part_path.clone();
            let intended_path = destination.to_path_buf();
            let validated_bytes = tokio::task::spawn_blocking(move || {
                validate_asset_file(&validation_path, &intended_path, max_bytes, require_image)
            })
            .await
            .map_err(|error| format!("Asset validation task panicked: {error}"))??;

            match fs::rename(&part_path, destination).await {
                Ok(()) => {
                    pending.published = true;
                    Ok(validated_bytes)
                }
                Err(_)
                    if asset_file_is_valid(destination, destination, max_bytes, require_image)
                        .await =>
                {
                    // Another concurrent download published a complete copy first.
                    let _ = fs::remove_file(&part_path).await;
                    pending.published = true;
                    Ok(validated_bytes)
                }
                Err(rename_error) => Err(format!("Failed to publish asset file: {rename_error}")),
            }
        }
        .await;

    result
}

/// 保存名と取得元を検査した一覧。ローカル参照は、同じ保存先を指す箇所もすべて残す。
#[derive(Debug)]
pub(crate) struct DownloadTargets {
    downloads: Vec<DownloadTarget>,
    links: Vec<LocalAssetLink>,
    is_fanbox: bool,
}

#[derive(Debug)]
struct LocalAssetLink {
    parent: String,
    field: &'static str,
    relative_path: String,
}

impl DownloadTarget {
    /// 棚に渡す資産の種類。本文の中で指す枠は `asset_reference` が決める。
    pub(crate) fn role(&self) -> &'static str {
        match self.sub_folder {
            "cover" => "cover",
            "illustrations" => "illustration",
            _ => "file",
        }
    }
}

impl DownloadTargets {
    pub(crate) fn downloads(&self) -> &[DownloadTarget] {
        &self.downloads
    }

    /// 抽出時に決めた保存先を、同じ応答の JSON に差し込む。
    pub(crate) fn inject_local_paths(&self, data: &mut Value, assets_dir_name: &str) {
        let data = if self.is_fanbox {
            crate::fanbox_api::payload::post_mut_or_self(data)
        } else {
            data
        };
        for link in &self.links {
            if let Some(parent) = data.pointer_mut(&link.parent) {
                parent[link.field] =
                    Value::String(format!("./{assets_dir_name}/{}", link.relative_path));
            }
        }
    }
}

fn pointer_token(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}

/// 応答を一度読み、ダウンロードと差し込みに使う保存先を揃える。
pub(crate) fn extract_download_targets(
    data: &Value,
    is_fanbox: bool,
) -> Result<DownloadTargets, String> {
    let mut targets = DownloadTargets {
        downloads: Vec::new(),
        links: Vec::new(),
        is_fanbox,
    };
    let mut destinations = HashMap::new();
    let mut add = |url: Option<&str>,
                   sub_folder: &'static str,
                   filename: String,
                   link: Option<(String, &'static str)>|
     -> Result<(), String> {
        if let Some((parent, field)) = link {
            targets.links.push(LocalAssetLink {
                parent,
                field,
                relative_path: format!("{sub_folder}/{filename}"),
            });
        }
        if let Some(url) = url {
            use std::collections::hash_map::Entry;
            match destinations.entry((sub_folder, filename.clone())) {
                Entry::Vacant(slot) => {
                    slot.insert(targets.downloads.len());
                    targets.downloads.push(DownloadTarget {
                        url: url.into(),
                        sub_folder,
                        filename,
                    });
                }
                Entry::Occupied(slot) => {
                    if targets.downloads[*slot.get()].url != url {
                        return Err(format!(
                            "同じ資産の保存先 {sub_folder}/{filename} に異なる取得元 URL が指定されています"
                        ));
                    }
                }
            }
        }
        Ok(())
    };

    let data = if is_fanbox {
        crate::fanbox_api::payload::post_or_self(data)
    } else {
        data
    };
    // 原寸が分かっていれば、縮小版より優先する。
    let cover = original_cover(data).or_else(|| {
        if is_fanbox {
            fanbox_cover_url(data)
        } else {
            data.get("cover_url")
                .and_then(Value::as_str)
                .or_else(|| data.pointer("/detail/cover_url").and_then(Value::as_str))
        }
    });
    if let Some(url) = cover {
        add(
            Some(url),
            "cover",
            sanitize_filename(&extract_filename(url, "cover.jpg")),
            Some((String::new(), "localCoverPath")),
        )?;
    }

    if is_fanbox {
        for (field, is_map, folder, url_field, filename) in [
            (
                "imageMap",
                true,
                "illustrations",
                "originalUrl",
                fanbox_image_filename as fn(&Value) -> String,
            ),
            ("fileMap", true, "files", "url", fanbox_file_filename),
            ("files", false, "files", "url", fanbox_file_filename),
            (
                "images",
                false,
                "illustrations",
                "originalUrl",
                fanbox_image_filename,
            ),
        ] {
            let parent = format!("/body/{field}");
            let Some(entries) = data.pointer(&parent) else {
                continue;
            };
            let mut add_entry = |key, entry: &Value| {
                // URL が欠けた項目にも、ローカル参照の保存名は残す。
                add(
                    entry.get(url_field).and_then(Value::as_str),
                    folder,
                    filename(entry),
                    Some((format!("{parent}/{key}"), "localPath")),
                )
            };
            if is_map {
                if let Some(entries) = entries.as_object() {
                    for (key, entry) in entries {
                        add_entry(pointer_token(key), entry)?;
                    }
                }
            } else if let Some(entries) = entries.as_array() {
                for (index, entry) in entries.iter().enumerate() {
                    add_entry(index.to_string(), entry)?;
                }
            }
        }
    } else {
        if let Some(illusts) = data.get("illusts").and_then(Value::as_object) {
            for (key, entry) in illusts {
                let parent = format!("/illusts/{}", pointer_token(key));
                if let Some((field, url)) = pixiv_webview_image(entry) {
                    let page = entry.get("page").and_then(Value::as_i64).unwrap_or(1) - 1;
                    let ext = extract_extension(url, "jpg");
                    // 小画像しか無い場合は取得だけ行い、元の参照はそのままにする。
                    let link =
                        (field != "small").then(|| (format!("{parent}/illust/images"), field));
                    add(
                        Some(url),
                        "illustrations",
                        sanitize_filename(&format!("{key}_p{page}.{ext}")),
                        link,
                    )?;
                } else if let Some(pages) = entry.get("pages").and_then(Value::as_array) {
                    let id = entry.get("illustId").and_then(Value::as_str).unwrap_or(key);
                    for (index, page) in pages.iter().enumerate() {
                        if let Some(url) = original_or_regular_url(page) {
                            let ext = extract_extension(url, "jpg");
                            add(
                                Some(url),
                                "illustrations",
                                sanitize_filename(&format!("{id}_p{index}.{ext}")),
                                Some((format!("{parent}/pages/{index}"), "localPath")),
                            )?;
                        }
                    }
                }
            }
        }
        if let Some(images) = data.get("images").and_then(Value::as_object) {
            for (id, image) in images {
                if let Some(url) = original_or_regular_url(image) {
                    let ext = extract_extension(url, "jpg");
                    add(
                        Some(url),
                        "illustrations",
                        sanitize_filename(&format!("inline_{id}.{ext}")),
                        Some((format!("/images/{}", pointer_token(id)), "localPath")),
                    )?;
                }
            }
        }
    }
    Ok(targets)
}

pub(crate) fn pixiv_webview_image(entry: &Value) -> Option<(&'static str, &str)> {
    let images = entry.pointer("/illust/images")?;
    ["original", "medium", "small"]
        .into_iter()
        .find_map(|field| Some((field, images.get(field)?.as_str()?)))
}

pub(crate) fn original_or_regular_url(value: &Value) -> Option<&str> {
    value
        .pointer("/urls/original")
        .and_then(Value::as_str)
        .or_else(|| value.pointer("/urls/regular").and_then(Value::as_str))
}

pub(crate) fn fanbox_cover_url(post: &Value) -> Option<&str> {
    post.get("coverImageUrl")
        .and_then(Value::as_str)
        .or_else(|| post.pointer("/cover/url").and_then(Value::as_str))
}

/// 保存前に補完した表紙。原寸が見つからず master を選んだ場合もある。
fn original_cover(data: &Value) -> Option<&str> {
    data.get(super::pixiv_originals::COVER_ORIGINAL_FIELD)
        .and_then(|v| v.as_str())
        .filter(|url| !url.trim().is_empty())
}

fn extract_filename(url: &str, default: &str) -> String {
    let raw = url
        .split('?')
        .next()
        .unwrap_or(url)
        .split('/')
        .next_back()
        .unwrap_or(default);
    if raw.trim().is_empty() {
        default.to_string()
    } else {
        raw.to_string()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct AssetReuseKey {
    sub_folder: &'static str,
    source_url: String,
}

fn asset_reuse_key(target: &DownloadTarget) -> AssetReuseKey {
    AssetReuseKey {
        sub_folder: target.sub_folder,
        source_url: asset_source_identity(&target.url),
    }
}

pub(crate) fn asset_source_identity(url: &str) -> String {
    let Ok(mut parsed) = reqwest::Url::parse(url) else {
        return url.to_string();
    };
    parsed.set_fragment(None);
    let known_cdn = parsed.host_str().is_some_and(|host| {
        host == "pximg.net"
            || host.ends_with(".pximg.net")
            || host == crate::source_assets::FANBOX_DOWNLOAD_HOST
    });
    if known_cdn {
        let mut pairs: Vec<_> = parsed
            .query_pairs()
            .filter(|(key, _)| {
                !matches!(
                    key.to_ascii_lowercase().as_str(),
                    "token" | "expires" | "signature" | "policy" | "key-pair-id"
                )
            })
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        pairs.sort();
        parsed.set_query(None);
        if !pairs.is_empty() {
            parsed.query_pairs_mut().extend_pairs(pairs);
        }
    }
    parsed.to_string()
}

fn index_existing_assets_in_other_versions(
    current_version_dir: &Path,
    requested: &[DownloadTarget],
    is_fanbox: bool,
) -> HashMap<AssetReuseKey, PathBuf> {
    let mut result = HashMap::new();
    let Some(work_root) = current_version_dir.parent() else {
        return result;
    };
    let Ok(entries) = std::fs::read_dir(work_root) else {
        return result;
    };
    let requested: HashSet<_> = requested.iter().map(asset_reuse_key).collect();
    let mut versions: Vec<_> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .filter(|path| path != current_version_dir)
        .collect();
    versions.sort_by_key(|path| {
        std::cmp::Reverse(
            path.file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.strip_prefix('v'))
                .and_then(|number| number.parse::<u64>().ok())
                .unwrap_or(0),
        )
    });
    for version_dir in versions {
        let json_path = {
            let original = version_dir.join("original.json");
            if original.is_file() {
                original
            } else {
                version_dir.join("data.json")
            }
        };
        let Ok(json_content) = std::fs::read_to_string(json_path) else {
            continue;
        };
        let Ok(json_data) = serde_json::from_str::<Value>(&json_content) else {
            continue;
        };
        let Ok(previous_targets) = extract_download_targets(&json_data, is_fanbox) else {
            continue;
        };
        for target in previous_targets.downloads() {
            let key = asset_reuse_key(target);
            if !requested.contains(&key) || result.contains_key(&key) {
                continue;
            }
            let candidate = version_dir
                .join("data_assets")
                .join(target.sub_folder)
                .join(&target.filename);
            if validate_asset_file(&candidate, &candidate, MAX_ASSET_DOWNLOAD_BYTES, false).is_ok()
            {
                result.insert(key, candidate);
            }
        }
        if result.len() == requested.len() {
            break;
        }
    }
    result
}

async fn copy_saved_asset(source: &Path, destination: &Path) -> Result<(), String> {
    let mut pending = create_unique_part_file(destination).await?;
    pending.file.take();
    fs::copy(source, &pending.path)
        .await
        .map_err(|error| format!("手元の画像・添付を写せませんでした: {error}"))?;
    if !asset_file_is_valid(&pending.path, destination, MAX_ASSET_DOWNLOAD_BYTES, false).await {
        return Err("手元の画像・添付の写しを確認できませんでした".to_string());
    }
    fs::rename(&pending.path, destination)
        .await
        .map_err(|error| error.to_string())?;
    pending.published = true;
    Ok(())
}

// 作業フォルダーを片付けたあと、非同期の作成処理が親ごと作り直さないようにする。
async fn create_asset_dir(path: &Path) -> std::io::Result<()> {
    match fs::create_dir(path).await {
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            if fs::metadata(path).await?.is_dir() {
                Ok(())
            } else {
                Err(error)
            }
        }
        result => result,
    }
}

/// 全てのアセットを一括並行ダウンロードし、ローカルリンクをバインドする
pub(crate) async fn download_and_link_assets(
    json_data: &mut Value,
    staging: &Arc<WorkDir>,
    targets: &DownloadTargets,
    cookie: Option<String>,
    user_agent: Option<String>,
) -> Result<(), String> {
    let parent_dir = staging.path();
    let assets_dir_name = "data_assets";
    let assets_dir = parent_dir.join(assets_dir_name);

    create_asset_dir(&assets_dir)
        .await
        .map_err(|e| e.to_string())?;
    let canonical_assets_dir = fs::canonicalize(&assets_dir)
        .await
        .map_err(|error| format!("Failed to resolve assets directory: {error}"))?;

    let download_targets = targets.downloads();
    let is_fanbox = targets.is_fanbox;
    let provider = if is_fanbox { "fanbox" } else { "pixiv" };
    let msg = format!(
        "[INFO] アセットの解析中... 合計 {} 件のアセットを検出しました（is_fanbox: {}）",
        download_targets.len(),
        is_fanbox
    );
    log::info!("{}", msg);

    if download_targets.is_empty() {
        let msg = "[INFO] ダウンロード対象のアセットは見つかりませんでした。";
        log::info!("{}", msg);
        return Ok(());
    }

    let referer = if is_fanbox {
        "https://www.fanbox.cc/"
    } else {
        "https://www.pixiv.net/"
    };
    // **総時間ではなく、無音の時間で切る。**
    //
    // `timeout` は接続から完了までの合計に効く。30秒だと、上限の 256MiB を
    // 落とし切るのに 68Mbps 以上の持続速度が要る計算になり、回線が細い人や
    // 大きな添付では**構造的に間に合わない**。しかも再試行は毎回まっさらな
    // 一時ファイルへ最初から落とし直すので、同じ理由で何度でも失敗する。
    //
    // 止まっている接続を捨てたいだけなので、見るのは「次のかたまりが来ない
    // 時間」でよい。落ち切るまでの合計には上限を置かない。
    // 同時に取る数は詳細設定（既定 2、今より増やせない）。
    let concurrency = crate::advanced_settings::asset_download_concurrency();
    let client = reqwest::Client::builder()
        .redirect(asset_redirect_policy())
        .read_timeout(crate::advanced_settings::source_timeout())
        .connect_timeout(std::time::Duration::from_secs(10))
        .pool_max_idle_per_host(concurrency)
        .build()
        .map_err(|error| format!("Asset HTTP client creation failed: {error}"))?;
    let mut join_set = JoinSet::new();
    let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(concurrency));
    let previous_dir = parent_dir.to_path_buf();
    let requested = download_targets.to_vec();
    let reusable_assets = tokio::task::spawn_blocking(move || {
        index_existing_assets_in_other_versions(&previous_dir, &requested, is_fanbox)
    })
    .await
    .map_err(|error| format!("Saved asset inspection failed: {error}"))?;

    for target in download_targets {
        let existing_path = reusable_assets.get(&asset_reuse_key(target)).cloned();
        let dest_folder = assets_dir.join(target.sub_folder);
        let dest_path = dest_folder.join(&target.filename);
        let url = target.url.clone();
        let client_clone = client.clone();
        let referer_str = referer.to_string();
        let cookie_clone = cookie.clone();
        let attach_cookie = is_fanbox && may_send_fanbox_cookie(&url);
        let ua_clone = user_agent.clone();
        let sem = semaphore.clone();
        let filename = target.filename.clone();
        let canonical_assets_dir = canonical_assets_dir.clone();
        let staging = Arc::clone(staging);

        join_set.spawn(async move {
            let _staging = staging;
            create_asset_dir(&dest_folder)
                .await
                .map_err(|e| format!("Failed to create folder: {}", e))?;
            let canonical_dest_folder = fs::canonicalize(&dest_folder)
                .await
                .map_err(|error| format!("Failed to resolve asset folder: {error}"))?;
            if !canonical_dest_folder.starts_with(&canonical_assets_dir) {
                return Err("画像・添付の保存先が作品のフォルダーの外にあります".to_string());
            }

            if asset_file_is_valid(
                &dest_path,
                &dest_path,
                MAX_ASSET_DOWNLOAD_BYTES,
                false,
            )
            .await
            {
                let msg = format!("[INFO] すでに保存されています（スキップします）: {}", filename);
                log::info!("{}", msg);
                return Ok::<(), String>(());
            }
            if let Ok(metadata) = fs::symlink_metadata(&dest_path).await {
                if metadata.file_type().is_file() || metadata.file_type().is_symlink() {
                    fs::remove_file(&dest_path)
                        .await
                        .map_err(|error| format!("Failed to remove invalid asset: {error}"))?;
                } else {
                    return Err("画像・添付の保存先に通常のファイルでない物があります".to_string());
                }
            }

            let _permit = sem.acquire_owned()
                .await
                .map_err(|e| format!("Failed to acquire semaphore permit: {}", e))?;
            if let Some(existing_path) = existing_path {
                match fs::hard_link(&existing_path, &dest_path).await {
                    Ok(_) => {
                        let msg = format!(
                            "[INFO] 過去バージョンの同一アセットを再利用しました: {}",
                            filename
                        );
                        log::info!("{}", msg);
                        return Ok::<(), String>(());
                    }
                    Err(e) => {
                        log::debug!("Hard link unavailable for {filename}: {e}; trying local copy");
                        match copy_saved_asset(&existing_path, &dest_path).await {
                            Ok(()) => { log::info!("過去バージョンのアセットをローカルコピーしました: {filename}"); return Ok(()); }
                            Err(error) => log::warn!("保存済みアセットを再利用できません: {filename}: {error}"),
                        }
                    }
                }
            }

            let url = reqwest::Url::parse(&url)
                .ok()
                .filter(|url| crate::source_assets::allows_asset_download(provider, url))
                .ok_or("画像・添付の取得先が対応する配信ホストではありません")?;
            log::info!("アセットのダウンロードを開始: {filename}");

            // HTTP エラーは同じ URL を即座に叩き直しても改善しにくい。
            // 429/503 は呼び出し元のジョブが分単位で待つ。ここでは通信断だけ
            // 一度待ち直し、複数のアセットで同時に再試行を重ねない。
            let mut attempts = 2;
            let delay = tokio::time::Duration::from_secs(5);

            loop {
                let res = async {
                    let mut req = client_clone.get(url.clone())
                        .header("Referer", &referer_str);

                    if attach_cookie {
                        if let Some(ref cookie_str) = cookie_clone {
                            if !cookie_str.is_empty() {
                                req = req.header("Cookie", cookie_str.as_str());
                            }
                        }
                    }

                    if let Some(ref ua_str) = ua_clone {
                        if !ua_str.is_empty() {
                            req = req.header("User-Agent", ua_str);
                        } else {
                            req = req.header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36");
                        }
                    } else {
                        req = req.header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36");
                    }

                    let response = req.send()
                        .await
                        .map_err(|error| format!("Network error: {}", asset_network_reason(&error)))?;

                    if !response.status().is_success() {
                        return Err(format!("HTTP {}", response.status()));
                    }
                    save_response_atomically(
                        response,
                        &dest_path,
                        MAX_ASSET_DOWNLOAD_BYTES,
                        false,
                    )
                    .await
                    .map(|_| ())
                }.await;

                match res {
                    Ok(_) => {
                        let msg = format!("[SUCCESS] 保存完了: {}", filename);
                        log::info!("{}", msg);
                        break;
                    }
                    Err(e) => {
                        attempts -= 1;
                        if attempts == 0 || !retryable_asset_error(&e) {
                            log::error!("アセットのダウンロードに失敗しました: {filename} ({e})");
                            return Err(e);
                        }
                        let msg = format!(
                            "[WARN] アセット取得に失敗しました。再試行します (残り {} 回) in {:?}. エラー: {}",
                            attempts,
                            delay,
                            e
                        );
                        log::warn!("{}", msg);
                        tokio::time::sleep(delay).await;
                    }
                }
            }

            Ok::<(), String>(())
        });
    }

    let mut success_count = 0;
    let mut fail_count = 0;
    // 最初の理由だけは持ち帰る。件数しか返さなかったころは、消された画像
    // （やり直しても無駄）と一時的な通信断（次で通る）が同じ一行になり、
    // ジョブの失敗分類も「その他」に落ちて再試行の判断ができなかった。
    let mut first_failure: Option<String> = None;
    while let Some(res) = join_set.join_next().await {
        match res {
            Ok(Ok(_)) => {
                success_count += 1;
            }
            Ok(Err(e)) => {
                fail_count += 1;
                let msg = format!("[ERROR] アセットダウンロードタスクが失敗しました: {}", e);
                log::error!("{}", msg);
                first_failure.get_or_insert(e);
            }
            Err(e) => {
                fail_count += 1;
                let msg = format!(
                    "[ERROR] アセットダウンロードタスクがパニックしました: {:?}",
                    e
                );
                log::error!("{}", msg);
                first_failure.get_or_insert_with(|| format!("asset task panicked: {e}"));
            }
        }
    }

    let msg = format!(
        "アセット処理完了。成功: {} 件, 失敗: {} 件",
        success_count, fail_count
    );
    log::info!("{}", msg);

    if fail_count > 0 {
        // 1件でも欠けたら保存そのものを取りやめる。中身の足りない版を
        // ライブラリに置くくらいなら、保存されなかったほうが分かりやすい。
        let reason = first_failure.unwrap_or_else(|| "reason unavailable".to_string());
        return Err(format!(
            "{fail_count} asset downloads failed ({success_count} succeeded): {reason}"
        ));
    }
    targets.inject_local_paths(json_data, assets_dir_name);

    Ok(())
}

/// やり直せば通りうる失敗か。送信できなかったときと、本体が途中で切れたとき。
fn retryable_asset_error(error: &str) -> bool {
    [
        "Network error:",
        "Streaming chunk error:",
        "Remote asset was truncated:",
    ]
    .iter()
    .any(|kind| error.starts_with(kind))
}

/// 取得先は署名付きの URL のことがあるので、通信エラーの文字列は種類だけに絞る。
pub(crate) fn asset_network_reason(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "時間内に応答がありません"
    } else if error.is_connect() {
        "接続できません"
    } else if error.is_body() {
        "応答を読み取れません"
    } else {
        "要求に失敗しました"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn test_directory(label: &str) -> PathBuf {
        let path =
            std::env::temp_dir().join(format!("piep_asset_{label}_{}", rand::random::<u64>()));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    async fn local_response(headers: &str, body: &[u8]) -> reqwest::Response {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let headers = headers.trim_end_matches("\r\n").to_string();
        let body = body.to_vec();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 1024];
            let _ = socket.read(&mut request).await;
            let response_head =
                format!("HTTP/1.1 200 OK\r\nConnection: close\r\n{headers}\r\n\r\n");
            socket.write_all(response_head.as_bytes()).await.unwrap();
            socket.write_all(&body).await.unwrap();
        });
        reqwest::Client::new()
            .get(format!("http://{address}/asset"))
            .send()
            .await
            .unwrap()
    }

    fn assert_no_part_files(directory: &Path) {
        assert!(std::fs::read_dir(directory).unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .ends_with(".part")
        }));
    }

    #[test]
    fn version_reuse_matches_the_source_asset_and_skips_damaged_files() {
        let root = test_directory("version_reuse");
        let mut paths = Vec::new();
        for (version, url) in [
            (1, "https://i.pximg.net/old.png?token=old"),
            (2, "https://i.pximg.net/new.png"),
        ] {
            let dir = root.join(format!("v{version}"));
            let folder = dir.join("data_assets/illustrations");
            std::fs::create_dir_all(&folder).unwrap();
            let path = folder.join("123_p0.png");
            image::RgbImage::from_pixel(2, 2, image::Rgb([version as u8, 20, 30]))
                .save(&path)
                .unwrap();
            std::fs::write(
                dir.join("original.json"),
                json!({"illusts":{"123":{"pages":[{"urls":{"original":url}}]}}}).to_string(),
            )
            .unwrap();
            paths.push(path);
        }
        let current = root.join("v3");
        std::fs::create_dir_all(&current).unwrap();
        let mut request = DownloadTarget {
            url: "https://i.pximg.net/old.png?token=renewed".into(),
            sub_folder: "illustrations",
            filename: "123_p0.png".into(),
        };
        let reused = index_existing_assets_in_other_versions(
            &current,
            std::slice::from_ref(&request),
            false,
        );
        assert_eq!(reused.get(&asset_reuse_key(&request)), Some(&paths[0]));
        request.filename = "renamed-cover.png".into();
        assert_eq!(
            index_existing_assets_in_other_versions(
                &current,
                std::slice::from_ref(&request),
                false
            )
            .get(&asset_reuse_key(&request)),
            Some(&paths[0])
        );
        request.url = "https://i.pximg.net/new.png".into();
        assert_eq!(
            index_existing_assets_in_other_versions(
                &current,
                std::slice::from_ref(&request),
                false
            )
            .get(&asset_reuse_key(&request)),
            Some(&paths[1])
        );
        std::fs::write(&paths[1], b"broken image").unwrap();
        assert!(index_existing_assets_in_other_versions(&current, &[request], false).is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn local_copy_fallback_is_validated_and_published_atomically() {
        let root = test_directory("local_copy");
        let source = root.join("source.png");
        let destination = root.join("destination.png");
        image::RgbImage::from_pixel(2, 2, image::Rgb([10, 20, 30]))
            .save(&source)
            .unwrap();
        copy_saved_asset(&source, &destination).await.unwrap();
        assert_eq!(
            std::fs::read(&source).unwrap(),
            std::fs::read(&destination).unwrap()
        );
        let broken = root.join("broken.png");
        let rejected = root.join("rejected.png");
        std::fs::write(&broken, b"partial image").unwrap();
        assert!(copy_saved_asset(&broken, &rejected).await.is_err());
        assert!(!rejected.exists());
        assert_no_part_files(&root);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn asset_identity_keeps_content_queries_and_only_ignores_known_cdn_auth_tokens() {
        assert_eq!(
            asset_source_identity("https://i.pximg.net/a.jpg?width=100&token=old"),
            asset_source_identity("https://i.pximg.net/a.jpg?token=new&width=100")
        );
        assert_ne!(
            asset_source_identity("https://i.pximg.net/a.jpg?width=100"),
            asset_source_identity("https://i.pximg.net/a.jpg?width=200")
        );
        assert_ne!(
            asset_source_identity("https://example.com/a.jpg?token=one"),
            asset_source_identity("https://example.com/a.jpg?token=two")
        );
    }

    #[test]
    fn asset_http_errors_are_left_to_the_job_instead_of_retried_in_a_burst() {
        assert!(!retryable_asset_error("HTTP 404 Not Found"));
        assert!(!retryable_asset_error("HTTP 429 Too Many Requests"));
        assert!(!retryable_asset_error("HTTP 503 Service Unavailable"));
        assert!(retryable_asset_error("Network error: connection reset"));
        assert!(retryable_asset_error(
            "Remote asset was truncated: 1 of 2 bytes arrived"
        ));
    }

    #[test]
    fn test_extract_pixiv_targets() {
        let data = json!({
            "cover_url": "https://example.com/cover.jpg",
            "illusts": {
                "123": {
                    "illustId": "123",
                    "pages": [
                        {
                            "urls": {
                                "original": "https://example.com/123_original.png"
                            }
                        }
                    ]
                }
            }
        });

        let plan = extract_download_targets(&data, false).unwrap();
        let targets = plan.downloads();

        assert_eq!(targets.len(), 2);
        assert_eq!(targets[0].url, "https://example.com/cover.jpg");
        assert_eq!(targets[0].sub_folder, "cover");
        assert_eq!(targets[0].filename, "cover.jpg");

        assert_eq!(targets[1].url, "https://example.com/123_original.png");
        assert_eq!(targets[1].sub_folder, "illustrations");
        assert_eq!(targets[1].filename, "123_p0.png");
    }

    #[test]
    fn shared_targets_merge_identical_references_and_reject_different_urls() {
        let data = json!({
            "illusts": {
                "first/~": {"illustId": "123", "pages": [{"urls": {"original": "https://example.invalid/first.png"}}]},
                "second": {"illustId": "123", "pages": [{"urls": {"original": "https://example.invalid/first.png"}}]}
            }
        });
        let plan = extract_download_targets(&data, false).unwrap();
        assert_eq!(plan.downloads().len(), 1);
        let mut linked = data.clone();
        plan.inject_local_paths(&mut linked, "data_assets");
        for key in ["first/~", "second"] {
            assert_eq!(
                linked["illusts"][key]["pages"][0]["localPath"],
                "./data_assets/illustrations/123_p0.png"
            );
        }

        let mut conflicting = data;
        conflicting["illusts"]["second"]["pages"][0]["urls"]["original"] =
            json!("https://example.invalid/second.png");
        let error = extract_download_targets(&conflicting, false).unwrap_err();
        assert!(error.contains("illustrations/123_p0.png"), "{error}");
        assert!(error.contains("異なる取得元 URL"), "{error}");
    }

    #[test]
    fn test_inject_pixiv_paths() {
        let mut data = json!({
            "cover_url": "https://example.com/cover.jpg",
            "illusts": {
                "123": {
                    "illustId": "123",
                    "pages": [
                        {
                            "urls": {
                                "original": "https://example.com/123_original.png"
                            }
                        }
                    ]
                }
            }
        });

        let targets = extract_download_targets(&data, false).unwrap();
        targets.inject_local_paths(&mut data, "novel_assets");

        assert_eq!(data["localCoverPath"], "./novel_assets/cover/cover.jpg");
        assert_eq!(
            data["illusts"]["123"]["pages"][0]["localPath"],
            "./novel_assets/illustrations/123_p0.png"
        );
    }

    #[test]
    fn test_sanitize_filename() {
        assert_eq!(sanitize_filename("test..jpg"), "test__jpg");
        assert_eq!(sanitize_filename("illust:123/p0.png"), "illust_123_p0.png");
        assert_eq!(sanitize_filename("  "), "asset_file");
    }

    #[test]
    fn fanbox_cookie_is_limited_to_exact_official_https_hosts() {
        for url in [
            "https://api.fanbox.cc/post.info?postId=1",
            "https://www.fanbox.cc/",
            "https://downloads.fanbox.cc/images/post/1/example.jpg",
        ] {
            assert!(may_send_fanbox_cookie(url), "rejected {url}");
        }
        for url in [
            "http://downloads.fanbox.cc/file",
            "https://downloads.fanbox.cc:444/file",
            "https://creator.fanbox.cc/file",
            "https://fanbox.cc.evil.example/file",
            "https://evil.example/?next=https://api.fanbox.cc",
            "not a url",
        ] {
            assert!(!may_send_fanbox_cookie(url), "accepted {url}");
        }
    }

    #[test]
    fn existing_images_require_a_valid_header_and_safe_dimensions() {
        let directory = test_directory("validation");
        let valid = directory.join("valid.png");
        image::RgbImage::from_pixel(2, 2, image::Rgb([10, 20, 30]))
            .save(&valid)
            .unwrap();
        assert!(validate_asset_file(&valid, &valid, 1024 * 1024, false).is_ok());

        let truncated = directory.join("truncated.png");
        std::fs::write(&truncated, b"\x89PNG\r\n\x1a\npartial").unwrap();
        assert!(validate_asset_file(&truncated, &truncated, 1024 * 1024, false).is_err());

        let empty = directory.join("empty.bin");
        std::fs::write(&empty, []).unwrap();
        assert!(validate_asset_file(&empty, &empty, 1024, false).is_err());
        let _ = std::fs::remove_dir_all(directory);
    }

    /// 同じ投稿に同名の添付が二つある、は実際に起きる - 名前を付けるのは
    /// creator だからだ。名前だけで保存先を決めていたころは、二つ目が
    /// 一つ目の中身を指したまま、エラーもなく保存が終わっていた。
    #[test]
    fn two_fanbox_attachments_sharing_a_name_get_separate_files() {
        let post = serde_json::json!({
            "body": {
                "files": [
                    { "id": "f1", "name": "資料", "url": "https://downloads.fanbox.cc/a/f1.zip" },
                    { "id": "f2", "name": "資料", "url": "https://downloads.fanbox.cc/b/f2.zip" },
                ]
            }
        });

        let plan = extract_download_targets(&post, true).unwrap();
        let targets = plan.downloads();
        assert_eq!(targets.len(), 2);
        assert_ne!(
            targets[0].filename, targets[1].filename,
            "同名の添付が同じ保存先を取り合っている: {:?}",
            targets,
        );

        // 埋め込まれる参照も、それぞれ自分のファイルを指すこと。抽出側と
        // 埋め込み側が別々に名前を組み立てていたのが、そもそもの穴だった。
        let mut injected = post.clone();
        plan.inject_local_paths(&mut injected, "data_assets");
        let files = injected["body"]["files"].as_array().unwrap();
        let first = files[0]["localPath"].as_str().unwrap();
        let second = files[1]["localPath"].as_str().unwrap();
        assert_ne!(first, second);
        assert!(
            first.ends_with(&targets[0].filename),
            "{first} vs {:?}",
            targets[0]
        );
        assert!(
            second.ends_with(&targets[1].filename),
            "{second} vs {:?}",
            targets[1]
        );
    }

    #[test]
    fn current_fanbox_wrapper_keeps_asset_extraction_and_injection_working() {
        let mut wrapped = serde_json::json!({
            "body": { "post": {
                "id": "1",
                "title": "画像投稿",
                "body": { "images": [{
                    "id": "image-1",
                    "extension": "jpg",
                    "originalUrl": "https://downloads.fanbox.cc/images/image-1.jpg"
                }] }
            }}
        });
        let targets = extract_download_targets(&wrapped, true).unwrap();
        assert_eq!(targets.downloads().len(), 1);

        targets.inject_local_paths(&mut wrapped, "data_assets");
        assert!(wrapped["body"]["post"]["body"]["images"][0]["localPath"]
            .as_str()
            .is_some_and(|path| path.ends_with("image-1.jpg")));
    }

    /// id を返さない形にも備える。同じ添付なら何度呼んでも同じ名前になり、
    /// 違う添付なら必ず違う名前になる、の両方が要る。
    #[test]
    fn attachments_without_an_id_are_still_told_apart_and_stay_stable() {
        let post = serde_json::json!({
            "body": {
                "files": [
                    { "name": "資料", "url": "https://downloads.fanbox.cc/a/x.zip" },
                    { "name": "資料", "url": "https://downloads.fanbox.cc/b/y.zip" },
                ]
            }
        });
        let plan = extract_download_targets(&post, true).unwrap();
        let targets = plan.downloads();
        assert_ne!(targets[0].filename, targets[1].filename);

        let again = extract_download_targets(&post, true).unwrap();
        assert_eq!(targets[0].filename, again.downloads()[0].filename);
    }

    #[tokio::test]
    async fn response_is_published_only_after_complete_atomic_write() {
        let directory = test_directory("atomic_success");
        let destination = directory.join("asset.bin");
        let response = local_response("Content-Length: 4\r\n", b"good").await;

        let written = save_response_atomically(response, &destination, 4, false)
            .await
            .unwrap();

        assert_eq!(written, 4);
        assert_eq!(std::fs::read(&destination).unwrap(), b"good");
        assert_no_part_files(&directory);
        let _ = std::fs::remove_dir_all(directory);
    }

    #[tokio::test]
    async fn declared_oversize_is_rejected_without_creating_any_file() {
        let directory = test_directory("declared_oversize");
        let destination = directory.join("asset.bin");
        let response = local_response("Content-Length: 5\r\n", b"large").await;

        assert!(save_response_atomically(response, &destination, 4, false)
            .await
            .is_err());
        assert!(!destination.exists());
        assert_no_part_files(&directory);
        let _ = std::fs::remove_dir_all(directory);
    }

    #[tokio::test]
    async fn streamed_oversize_and_truncation_remove_the_part_file() {
        let directory = test_directory("stream_failures");

        let oversized_destination = directory.join("oversized.bin");
        let oversized =
            local_response("Transfer-Encoding: chunked\r\n", b"5\r\nlarge\r\n0\r\n\r\n").await;
        assert!(
            save_response_atomically(oversized, &oversized_destination, 4, false)
                .await
                .is_err()
        );
        assert!(!oversized_destination.exists());
        assert_no_part_files(&directory);

        let truncated_destination = directory.join("truncated.bin");
        let truncated = local_response("Content-Length: 10\r\n", b"short").await;
        assert!(
            save_response_atomically(truncated, &truncated_destination, 16, false)
                .await
                .is_err()
        );
        assert!(!truncated_destination.exists());
        assert_no_part_files(&directory);
        let _ = std::fs::remove_dir_all(directory);
    }
}
