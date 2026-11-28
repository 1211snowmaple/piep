use piep_reader_render::image_reference::{image_references, ImageTarget};
use serde_json::Value;
use std::collections::HashSet;

/// Fields the App API blanked when it gated an R-18 novel. The age-gate cover
/// is the evidence: an empty caption on its own is an ordinary author choice.
/// Once the web detail has been consulted, a blank field is what the source
/// really holds and is no longer reported.
pub(crate) fn masked_pixiv_metadata(value: &Value) -> Vec<&'static str> {
    crate::library::masked_pixiv_metadata(value)
}

pub(crate) fn masked_metadata_label(fields: &[&str]) -> String {
    fields
        .iter()
        .map(|field| match *field {
            "title" => "題名",
            "caption" => "説明",
            _ => "タグ",
        })
        .collect::<Vec<_>>()
        .join("・")
}

fn missing_saved_references(text: &str, filenames: &HashSet<String>) -> Vec<String> {
    let mut missing = Vec::new();
    for reference in image_references(text) {
        let available = reference.target.is_some_and(|target| {
            let stem = target.asset_stem();
            let alternate = match target {
                ImageTarget::Illustration { page, .. } => {
                    Some(format!("{}_p{}", reference.spec(), page.unwrap_or(1) - 1))
                }
                ImageTarget::Uploaded { .. } => None,
            };
            filenames.iter().any(|filename| {
                let filename = filename.strip_prefix("illust_").unwrap_or(filename);
                filename
                    .split_once('.')
                    .is_some_and(|(name, _)| name == stem || Some(name) == alternate.as_deref())
            })
        });
        if !available && !missing.iter().any(|existing| existing == reference.raw) {
            missing.push(reference.raw.to_string());
        }
    }
    missing
}

pub(crate) fn pixiv_missing_references_for_filenames(
    value: &Value,
    filenames: impl IntoIterator<Item = String>,
) -> Vec<String> {
    let text = value
        .get("text")
        .or_else(|| value.pointer("/detail/text"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    missing_saved_references(text, &filenames.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn references_require_the_exact_page_and_real_filename() {
        let names = HashSet::from([
            "123_p1.jpg".into(),
            "illust_456-3_p2.png".into(),
            "inline_789.jpg".into(),
        ]);
        assert_eq!(missing_saved_references(
            "[pixivimage:123-2][pixivimage:456-3][uploadedimage:789][pixivimage:123][pixivimage:123-0][pixivimage:id=123][pixivimage:123]", &names),
            vec!["[pixivimage:123]", "[pixivimage:123-0]", "[pixivimage:id=123]"]);
    }

    #[test]
    fn malformed_uploaded_references_are_missing_even_with_matching_filenames() {
        let names = HashSet::from(["inline_789-2.jpg".into()]);
        assert_eq!(
            missing_saved_references("前[uploadedimage:789-2][pixivimage:]後", &names),
            ["[uploadedimage:789-2]", "[pixivimage:]"]
        );
    }

    #[test]
    fn masked_details_need_the_age_gate_and_an_unconsulted_web_detail() {
        let gate = "https://s.pximg.net/common/images/limit_r18g_100.png";
        let masked = serde_json::json!({"detail":{"title":"","caption":" ","cover_url":gate}});
        assert_eq!(
            masked_pixiv_metadata(&masked),
            vec!["title", "caption", "tags"]
        );
        assert_eq!(
            masked_metadata_label(&masked_pixiv_metadata(&masked)),
            "題名・説明・タグ"
        );
        let filled = serde_json::json!({"cover_url":gate,"detail":{"title":"題","caption":"説明","tags":[{"name":"R-18"}]}});
        assert!(masked_pixiv_metadata(&filled).is_empty());
        let ungated = serde_json::json!({"cover_url":"https://i.pximg.net/a.jpg","detail":{"title":"題","caption":"","tags":[]}});
        assert!(masked_pixiv_metadata(&ungated).is_empty());
        let consulted = serde_json::json!({"cover_url":gate,"web_detail":{},"detail":{"title":"題","caption":"","tags":[]}});
        assert!(masked_pixiv_metadata(&consulted).is_empty());
    }
}
