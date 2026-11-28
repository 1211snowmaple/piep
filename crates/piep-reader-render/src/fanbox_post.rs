//! FANBOX の投稿の包みと、閲覧・比較で共有する本文の解釈。

mod payload;
pub use payload::{into_post, post_mut_or_self, post_or_self, post_ref};

use serde_json::Value;

pub(crate) fn text(value: &Value) -> Option<&str> {
    value.get("text").and_then(Value::as_str)
}

pub(crate) enum PostContent<'a> {
    Text(&'a str),
    Body {
        body: &'a Value,
        blocks: Option<&'a [Value]>,
    },
    Empty,
}

pub(crate) fn content(post: &Value) -> PostContent<'_> {
    // 空白だけの投稿直下の text で、body の本文を隠さない。
    if let Some(text) = text(post).filter(|text| !text.trim().is_empty()) {
        return PostContent::Text(text);
    }
    match post.get("body") {
        Some(body) => PostContent::Body {
            body,
            blocks: body
                .get("blocks")
                .and_then(Value::as_array)
                .map(Vec::as_slice),
        },
        None => PostContent::Empty,
    }
}

pub(crate) enum BlockKind<'a> {
    Heading,
    Paragraph,
    Image,
    File,
    UrlEmbed,
    Embed,
    AttachmentNotice,
    Other(&'a str),
}

pub(crate) fn block_kind(block: &Value) -> BlockKind<'_> {
    match block
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
    {
        "header" | "h" => BlockKind::Heading,
        "p" | "paragraph" => BlockKind::Paragraph,
        "image" => BlockKind::Image,
        "file" => BlockKind::File,
        "url_embed" => BlockKind::UrlEmbed,
        "embed" => BlockKind::Embed,
        crate::NOTICE_BLOCK_TYPE => BlockKind::AttachmentNotice,
        kind => BlockKind::Other(kind),
    }
}

/// 包みを外した投稿から、比較する本文を表示順に取り出す。
pub fn plain_text(post: &Value) -> String {
    match content(post) {
        PostContent::Text(text) => text.to_owned(),
        PostContent::Body {
            blocks: Some(blocks),
            ..
        } => blocks
            .iter()
            .filter(|block| {
                matches!(
                    block_kind(block),
                    BlockKind::Heading | BlockKind::Paragraph | BlockKind::Other(_)
                )
            })
            .filter_map(text)
            .filter(|text| !text.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n\n"),
        PostContent::Body { body, blocks: None } => text(body).unwrap_or_default().to_owned(),
        PostContent::Empty => String::new(),
    }
}
