use crate::source_assets::{is_pixiv_placeholder_image, pixiv_image_path, PixivImageDirectory};

pub use piep_storage::Fingerprint;

/// 棚のコピーや端末間の送受信でも変わらない識別子。
pub type LibraryId = uuid::Uuid;

/// 閲覧制限の表紙があり、web 詳細で確認していない空欄だけを未取得とする。
pub(crate) fn masked_pixiv_metadata(value: &serde_json::Value) -> Vec<&'static str> {
    use serde_json::Value;
    let gated = [value.get("cover_url"), value.pointer("/detail/cover_url")]
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(is_pixiv_placeholder_image);
    if !gated || value.get("web_detail").is_some_and(Value::is_object) {
        return Vec::new();
    }
    let detail = value.get("detail").unwrap_or(&Value::Null);
    ["title", "caption", "tags"]
        .into_iter()
        .filter(|key| {
            detail.get(*key).is_none_or(|field| {
                field.is_null()
                    || field.as_str().is_some_and(|text| text.trim().is_empty())
                    || field.as_array().is_some_and(Vec::is_empty)
            })
        })
        .collect()
}

/// pixiv の既知の表紙・挿絵形式だけ、品質によらない識別子を作る。
/// 未知の URL は厳密比較へ戻し、他の画像を同じものと推測しない。
pub fn cover_identity(provider: &str, url: &str) -> String {
    image_identity(provider, url)
}

pub fn image_identity(provider: &str, url: &str) -> String {
    if provider == "pixiv" {
        if let Some(identity) = pixiv_image_identity(url) {
            return identity;
        }
    }
    format!("url:v1:{provider}:{url}")
}

fn pixiv_image_identity(url: &str) -> Option<String> {
    use PixivImageDirectory::*;
    let parsed = url::Url::parse(url).ok()?;
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return None;
    }
    let image = pixiv_image_path(&parsed)?;
    let (kind, is_master) = match image.directory {
        NovelCoverOriginal => ("novel-cover", false),
        NovelCoverMaster => ("novel-cover", true),
        IllustrationOriginal => ("illustration", false),
        IllustrationMaster => ("illustration", true),
        Other => return None,
    };
    let (stem, ext) = image.asset.strip_prefix("img/")?.rsplit_once('.')?;
    if !matches!(ext, "jpg" | "jpeg" | "png" | "gif") {
        return None;
    }
    let stem = if is_master {
        stem.strip_suffix("_master1200")?
    } else {
        stem
    };
    // 日時と固有名を含む既知の形に限る。形式の拡張は試験と一緒に行う。
    let parts: Vec<_> = stem.split('/').collect();
    if parts.len() != 7
        || !parts[..6].iter().all(|part| is_ascii_number(part))
        || parts[6].is_empty()
        || !parts[6]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return None;
    }
    if kind == "illustration" {
        let (id, page) = parts[6].split_once("_p")?;
        if !is_ascii_number(id) || !is_ascii_number(page) {
            return None;
        }
    }
    Some(format!("pixiv:{kind}:v1:{stem}"))
}

fn is_ascii_number(part: &str) -> bool {
    !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cover_quality_is_independent_of_author_changes() {
        let base = "2024/11/15/19/39/13/ci23413112_bbb0c381";
        let thumb = format!(
            "https://i.pximg.net/c/240x480_80/novel-cover-master/img/{base}_master1200.jpg"
        );
        let original = format!("https://i.pximg.net/novel-cover-original/img/{base}.png");
        assert_eq!(
            cover_identity("pixiv", &thumb),
            cover_identity("pixiv", &original)
        );
        assert_ne!(
            cover_identity("pixiv", &original),
            cover_identity("pixiv", &original.replace("bbb0", "cccc"))
        );
        for unknown in [
            original.replace("i.pximg.net", "elsewhere.invalid"),
            format!("{original}?unknown=1"),
            "https://i.pximg.net/novel-cover-original/img/custom.png".into(),
        ] {
            assert!(cover_identity("pixiv", &unknown).starts_with("url:v1:"));
        }
    }

    #[test]
    fn file_ids_cannot_be_paths() {
        let id = Fingerprint::of(b"original\0bytes");
        assert_eq!(Fingerprint::parse(&id.to_string()).unwrap(), id);
        for invalid in ["../test", "", "こんにちは", &"g".repeat(64)] {
            assert!(Fingerprint::parse(invalid).is_err());
        }
    }

    #[test]
    fn illustration_originals_and_masters_share_identity_but_pages_and_replacements_do_not() {
        let thumb="https://i.pximg.net/c/1200x1200/img-master/img/2026/01/02/03/04/05/123_p0_master1200.jpg";
        let original = "https://i.pximg.net/img-original/img/2026/01/02/03/04/05/123_p0.png";
        assert_eq!(
            image_identity("pixiv", thumb),
            image_identity("pixiv", original)
        );
        assert_ne!(
            image_identity("pixiv", original),
            image_identity("pixiv", &original.replace("_p0", "_p1"))
        );
        assert_ne!(
            image_identity("pixiv", original),
            image_identity("pixiv", &original.replace("03/04/05", "03/04/06"))
        );
        for unknown in [
            original.replace("123_p0", "unknown"),
            format!("{original}?unknown=1"),
        ] {
            assert!(image_identity("pixiv", &unknown).starts_with("url:v1:"));
        }
    }
}
