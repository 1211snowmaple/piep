//! 取得元の本文の指定と、取得した画像・添付の名前・URL を照合する共通の規則。
use super::{BodyAssetReference, SourceBody};
use piep_storage::filename::sanitize_filename;
use serde_json::Value;
use std::path::Path;

pub(crate) fn entry<'a>(body: &'a SourceBody, reference: &BodyAssetReference) -> Option<&'a Value> {
    let SourceBody::FanboxBody(body) = body else {
        return None;
    };
    match reference {
        BodyAssetReference::ArticleImage { key } => body.get("imageMap")?.get(key),
        BodyAssetReference::ArticleFile { key } => body.get("fileMap")?.get(key),
        BodyAssetReference::ArticleImageAt { index } => body.get("images")?.get(*index as usize),
        BodyAssetReference::ArticleFileAt { index } => body.get("files")?.get(*index as usize),
        _ => None,
    }
}

pub(crate) fn source_matches(
    body: &SourceBody,
    reference: &BodyAssetReference,
    name: &str,
    held_url: Option<&str>,
) -> bool {
    let data = entry(body, reference);
    let url = data
        .and_then(|v| {
            v.get(if reference.is_image() {
                "originalUrl"
            } else {
                "url"
            })
        })
        .and_then(Value::as_str);
    if url.is_some_and(|url| held_url == Some(url)) {
        return true;
    }
    if url.is_some() && held_url.is_some() {
        return false;
    }
    let mut stems = Vec::new();
    match reference {
        BodyAssetReference::PixivUploaded { image_id } => stems.extend([
            format!("inline_{image_id}"),
            image_id.clone(),
            format!("illust_inline_{image_id}"),
        ]),
        BodyAssetReference::PixivIllustration {
            illustration_id,
            page,
        } => stems.extend([
            format!("{illustration_id}_p{}", page - 1),
            format!("illust_{illustration_id}_p{}", page - 1),
            format!("{illustration_id}-{page}_p{}", page - 1),
        ]),
        _ => {
            let Some(id) = data.and_then(|v| v.get("id")).and_then(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .or_else(|| v.as_i64().map(|n| n.to_string()))
            }) else {
                return false;
            };
            let stem = if reference.is_image() {
                id
            } else {
                let Some(title) = data.and_then(|v| v.get("name")).and_then(Value::as_str) else {
                    return false;
                };
                format!("{title}_{id}")
            };
            // 拡張子付きの保存名で正規化し、長さ制限と予約名の扱いを取得時に揃える。
            let path = Path::new(name);
            let original = match path.extension().and_then(|ext| ext.to_str()) {
                Some(ext) => format!("{stem}.{ext}"),
                None => stem,
            };
            let candidate = sanitize_filename(&original);
            return path
                .file_name()
                .is_some_and(|name| name == candidate.as_str());
        }
    }
    let stem = Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    stems.iter().any(|name| name == stem)
}
