//! 原応答どうしの照合。比較項目はその場で組み立て、棚には記録しない。

use crate::downloader::asset_downloader::{
    extract_download_targets, fanbox_cover_url, DownloadTargets,
};
use crate::fanbox_api::payload::post_or_self;
use crate::library::{asset_reference, image_identity, Fingerprint, ResourceReference, SourceBody};
use piep_reader_render::fanbox_post;
use serde_json::Value;
use std::borrow::Cow;
use std::collections::BTreeSet;

#[derive(Debug, PartialEq, Eq)]
struct PixivMetadata<'a> {
    title: &'a str,
    caption: &'a str,
    tags: Vec<&'a str>,
    series_id: Cow<'a, str>,
    cover: Option<String>,
}

struct PixivResponse<'a> {
    data: &'a Value,
    detail: &'a Value,
}

impl<'a> PixivResponse<'a> {
    fn new(data: &'a Value) -> Self {
        Self {
            data,
            detail: data.get("detail").unwrap_or(data),
        }
    }

    fn field(&self, names: &[&str]) -> Option<&'a Value> {
        [self.detail, self.data].into_iter().find_map(|data| {
            names
                .iter()
                .find_map(|name| data.get(*name).filter(|v| !v.is_null()))
        })
    }

    fn metadata(&self, cover_url: Option<&str>) -> PixivMetadata<'a> {
        let text = |name| self.field(&[name]).and_then(Value::as_str).unwrap_or("");
        let tags = self
            .field(&["tags"])
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|tag| {
                tag.as_str()
                    .or_else(|| tag.get("name").and_then(Value::as_str))
                    .or_else(|| tag.get("tag").and_then(Value::as_str))
            })
            .collect();
        let series_id = match self.field(&["series_id", "seriesId"]) {
            Some(Value::Number(id)) => Cow::Owned(id.to_string()),
            Some(Value::String(id)) => Cow::Borrowed(id.as_str()),
            _ => Cow::Borrowed(""),
        };
        PixivMetadata {
            title: text("title"),
            caption: text("caption"),
            tags,
            series_id,
            cover: cover_url
                .filter(|url| !url.is_empty())
                .map(|url| image_identity("pixiv", url)),
        }
    }

    fn detail_metadata(&self) -> PixivMetadata<'a> {
        self.metadata(
            self.field(&["cover_url", "coverUrl"])
                .and_then(Value::as_str),
        )
    }

    fn text_length(&self) -> Option<u64> {
        self.field(&["text_length", "textLength"])
            .and_then(Value::as_u64)
    }

    fn text(&self) -> &'a str {
        self.data
            .get("text")
            .or_else(|| self.detail.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("")
    }

    fn full_items(&self, targets: &DownloadTargets) -> Result<PixivContent<'a>, String> {
        // 本文と一緒に選んだ表紙を使う。保存時に補った原寸は取得元の変更に含めない。
        let cover_url = [self.data, self.detail].into_iter().find_map(|data| {
            ["cover_url", "coverUrl"]
                .into_iter()
                .find_map(|name| data.get(name).and_then(Value::as_str))
        });
        let illustrations = targets
            .downloads()
            .iter()
            .filter(|target| target.role() == "illustration")
            .map(|target| {
                let slot = asset_reference(target.role(), &target.filename)
                    .map_err(|error| error.to_string())?;
                Ok((slot, image_identity("pixiv", &target.url)))
            })
            .collect::<Result<_, String>>()?;
        Ok(PixivContent {
            metadata: self.metadata(cover_url),
            text: self.text(),
            illustrations,
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
struct PixivContent<'a> {
    metadata: PixivMetadata<'a>,
    text: &'a str,
    illustrations: BTreeSet<(ResourceReference, String)>,
}

/// 作品詳細が返す項目だけを照合する。表紙は保存側も作品詳細の観測を使う。
pub(in crate::commands) fn same_pixiv_detail(original: &Value, observed: &Value) -> bool {
    let original = PixivResponse::new(original);
    let observed = PixivResponse::new(observed);
    original
        .text_length()
        .zip(observed.text_length())
        .is_some_and(|(old, new)| old == new)
        && original.detail_metadata() == observed.detail_metadata()
}

struct FanboxContent<'a> {
    metadata: [Option<&'a Value>; 6],
    published_at: Option<&'a str>,
    updated_at: Option<&'a str>,
    text: Fingerprint,
    body: Fingerprint,
    cover: Option<String>,
    assets: BTreeSet<(&'static str, &'a str, String)>,
}

impl<'a> FanboxContent<'a> {
    fn from_post(post: &'a Value, targets: &'a DownloadTargets) -> Result<Option<Self>, String> {
        let Some(body) = post.get("body").filter(|body| body.is_object()) else {
            return Ok(None);
        };
        let body = SourceBody::FanboxBody(body.clone())
            .semantic_fingerprint()
            .map_err(|error| error.to_string())?;
        let assets = targets
            .downloads()
            .iter()
            .filter(|target| target.role() != "cover")
            .map(|target| {
                (
                    target.role(),
                    target.filename.as_str(),
                    if target.role() == "file" {
                        target.url.clone()
                    } else {
                        image_identity("fanbox", &target.url)
                    },
                )
            })
            .collect();
        Ok(Some(Self {
            metadata: ["title", "caption", "tags", "creatorId", "user", "type"]
                .map(|key| post.get(key)),
            published_at: post.get("publishedDatetime").and_then(Value::as_str),
            updated_at: fanbox_post_updated_at(post),
            text: Fingerprint::of(fanbox_post::plain_text(post).as_bytes()),
            body,
            cover: fanbox_cover_url(post).map(|url| image_identity("fanbox", url)),
            assets,
        }))
    }

    fn matches(&self, other: &Self) -> bool {
        self.metadata == other.metadata
            && self.text == other.text
            && self.body == other.body
            && self.cover == other.cover
            && self.assets == other.assets
            && crate::source_time::same_instant(self.published_at, other.published_at)
            && crate::source_time::same_instant(self.updated_at, other.updated_at)
    }
}

fn fanbox_post_updated_at(post: &Value) -> Option<&str> {
    post.get("updatedDatetime").and_then(Value::as_str)
}

pub(in crate::commands) fn fanbox_updated_at(data: &Value) -> Option<&str> {
    fanbox_post_updated_at(post_or_self(data))
}

/// 更新確認と保存短絡で、原応答から同じ項目を作って比べる。
pub(crate) fn same_content(
    original: &Value,
    fetched: &Value,
    source: &str,
    fetched_targets: Option<&DownloadTargets>,
) -> Result<bool, String> {
    let fanbox = match source {
        "fanbox" => true,
        "pixiv" => false,
        _ => return Ok(original == fetched),
    };
    let Ok(original_targets) = extract_download_targets(original, fanbox) else {
        return Ok(false);
    };
    let extracted;
    let fetched_targets = match fetched_targets {
        Some(targets) => targets,
        None => {
            let Ok(targets) = extract_download_targets(fetched, fanbox) else {
                return Ok(false);
            };
            extracted = targets;
            &extracted
        }
    };
    if fanbox {
        let original = FanboxContent::from_post(post_or_self(original), &original_targets)?;
        let fetched = FanboxContent::from_post(post_or_self(fetched), fetched_targets)?;
        return Ok(original
            .zip(fetched)
            .is_some_and(|(old, new)| old.matches(&new)));
    }
    Ok(PixivResponse::new(original).full_items(&original_targets)?
        == PixivResponse::new(fetched).full_items(fetched_targets)?)
}

/// 未保存の応答から改稿プレビュー用の平文を取り出す。
pub(crate) fn fetched_plain_text(data: &Value, source: &str) -> String {
    match source {
        "pixiv" => PixivResponse::new(data).text().to_owned(),
        "fanbox" => fanbox_post::plain_text(post_or_self(data)),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    fn assert_fanbox_comparison_text(post: serde_json::Value, expected: &str) {
        let wrapped = json!({ "body": { "post": post } });
        let text = fetched_plain_text(&wrapped, "fanbox");
        assert_eq!(text, expected);
        assert_eq!(text.chars().count(), expected.chars().count());
        let targets = extract_download_targets(&wrapped, true).unwrap();
        let items = FanboxContent::from_post(post_or_self(&wrapped), &targets)
            .unwrap()
            .unwrap();
        let expected_hash: String = Sha256::digest(expected.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(items.text.to_string(), expected_hash);
    }

    #[test]
    fn fanbox_comparison_preserves_article_and_text_post_prose() {
        for (kind, body, expected) in [
            (
                "article",
                json!({ "blocks": [
                    { "type": "header", "text": "見出し" },
                    { "type": "p", "text": "  本文😀  " },
                    { "type": "p", "text": " \n " },
                    { "type": "image", "text": "画像" },
                    { "type": "file", "text": "添付" },
                    { "type": "embed", "text": "埋め込み" },
                    { "type": "url_embed", "text": "リンク" }
                ], "text": "ブロックがあるときは使わない" }),
                "見出し\n\n  本文😀  ",
            ),
            (
                "text",
                json!({ "text": "一行目\n二行目" }),
                "一行目\n二行目",
            ),
        ] {
            assert_fanbox_comparison_text(
                json!({ "id": "1", "type": kind, "body": body }),
                expected,
            );
        }
    }

    #[test]
    fn fanbox_comparison_follows_the_rendered_text() {
        for (post, expected) in [
            (
                json!({ "id": "1", "type": "text", "text": "表示する本文", "body": {
                    "text": "表示されない本文"
                } }),
                "表示する本文",
            ),
            (
                json!({ "id": "1", "type": "article", "text": " ", "body": { "blocks": [
                    { "type": "h", "text": "見出し" },
                    { "type": "paragraph", "text": "段落" },
                    { "type": "unknown", "text": "読める本文" }
                ] } }),
                "見出し\n\n段落\n\n読める本文",
            ),
        ] {
            let html = piep_reader_render::parser::parse_fanbox_value_to_html(&post, &[]);
            for text in expected.split("\n\n") {
                assert!(html.contains(text), "{html}");
            }
            assert_fanbox_comparison_text(post, expected);
        }
    }
}
