//! 本文中の挿絵指定を原文の位置とともに読む。
//!
//! ID とページは半角数字だけ。取得元の ID は半角なので、全角の数字は取りに行けない指定として扱う。

use regex::Regex;
use std::{ops::Range, sync::LazyLock};

static IMAGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[(uploadedimage|pixivimage):(?:([0-9]+)(?:-([0-9]+))?|[^\]\r\n]*)\]").unwrap()
});

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageKind {
    Illustration,
    Uploaded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageTarget<'a> {
    Illustration { id: &'a str, page: Option<u64> },
    Uploaded { id: &'a str },
}

impl ImageTarget<'_> {
    /// 保存画像の拡張子を除いた名前。本文のページ指定は 1 起点、保存名は 0 起点。
    pub fn asset_stem(self) -> String {
        match self {
            Self::Illustration { id, page } => format!("{id}_p{}", page.unwrap_or(1) - 1),
            Self::Uploaded { id } => format!("inline_{id}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageReference<'a> {
    pub kind: ImageKind,
    pub raw: &'a str,
    pub range: Range<usize>,
    /// 有効な指定だけが画像を指す。ページ省略時は 1 ページ目を指す。
    pub target: Option<ImageTarget<'a>>,
}

impl ImageReference<'_> {
    pub fn spec(&self) -> &str {
        let prefix = match self.kind {
            ImageKind::Illustration => "[pixivimage:",
            ImageKind::Uploaded => "[uploadedimage:",
        };
        &self.raw[prefix.len()..self.raw.len() - 1]
    }
}

/// 閉じカッコまでが同じ行にある指定を、無効なものも含めて本文順に返す。
pub fn image_references(text: &str) -> impl Iterator<Item = ImageReference<'_>> {
    IMAGE.captures_iter(text).map(|captures| {
        let matched = captures.get(0).unwrap();
        let kind = if &captures[1] == "pixivimage" {
            ImageKind::Illustration
        } else {
            ImageKind::Uploaded
        };
        let target = captures.get(2).and_then(|id| {
            let id = id.as_str();
            match (kind, captures.get(3)) {
                (ImageKind::Illustration, page) => {
                    let page = match page {
                        Some(page) => Some(page.as_str().parse::<u64>().ok().filter(|&n| n > 0)?),
                        None => None,
                    };
                    Some(ImageTarget::Illustration { id, page })
                }
                (ImageKind::Uploaded, None) => Some(ImageTarget::Uploaded { id }),
                (ImageKind::Uploaded, Some(_)) => None,
            }
        });
        ImageReference {
            kind,
            raw: matched.as_str(),
            range: matched.range(),
            target,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Case {
        raw: String,
        kind: String,
        id: Option<String>,
        page: Option<String>,
    }

    #[test]
    fn parses_shared_cases_and_reports_their_original_byte_ranges() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../../shared/imageReferences.test.json"))
                .unwrap();
        let mut body = "前[uploadedimage:改\n行]".to_string();
        let mut expected_ranges = Vec::new();
        for case in &cases {
            let start = body.len();
            body.push_str(&case.raw);
            expected_ranges.push(start..body.len());
            body.push_str("本文");
        }
        body.push_str("[pixivimage:123");
        let parsed: Vec<_> = image_references(&body).collect();
        assert_eq!(parsed.len(), cases.len());
        for ((reference, case), range) in parsed.into_iter().zip(cases).zip(expected_ranges) {
            let kind = match case.kind.as_str() {
                "pixivimage" => ImageKind::Illustration,
                "uploadedimage" => ImageKind::Uploaded,
                _ => panic!("試験データの種類が不明"),
            };
            let target = case.id.as_deref().map(|id| match kind {
                ImageKind::Illustration => ImageTarget::Illustration {
                    id,
                    page: case.page.map(|page| page.parse().unwrap()),
                },
                ImageKind::Uploaded => ImageTarget::Uploaded { id },
            });
            assert_eq!(reference.kind, kind);
            assert_eq!(reference.raw, case.raw);
            assert_eq!(reference.range, range);
            assert_eq!(reference.target, target, "{}", case.raw);
        }
    }
}
