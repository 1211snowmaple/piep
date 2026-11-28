//! 実行キューに載せる作品の、表示用の情報（作者・公開日など）。本文は含めない。
use piep_reader_render::fanbox_post::post_or_self;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionMetadata {
    pub author_name: Option<String>,
    pub published_at: Option<String>,
    pub updated_at: Option<String>,
    pub saved_at: Option<String>,
}

impl ExecutionMetadata {
    pub fn from_payload(payload: &serde_json::Value) -> Self {
        fn field(value: &serde_json::Value, paths: &[&str]) -> Option<String> {
            paths.iter().find_map(|path| {
                value
                    .pointer(path)
                    .and_then(serde_json::Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string)
            })
        }
        let value = payload.get("originalData").unwrap_or(payload);
        let value = post_or_self(value);
        Self {
            author_name: field(
                value,
                &[
                    "/user/name",
                    "/creator/name",
                    "/authorName",
                    "/userName",
                    "/author_name",
                    "/detail/user/name",
                    "/detail/authorName",
                ],
            ),
            published_at: field(
                value,
                &[
                    "/create_date",
                    "/createDate",
                    "/publishedDatetime",
                    "/cdate",
                    "/detail/createDate",
                    "/detail/cdate",
                ],
            ),
            updated_at: field(
                value,
                &[
                    "/uploadDate",
                    "/updateDate",
                    "/updatedDatetime",
                    "/detail/uploadDate",
                ],
            ),
            saved_at: None,
        }
    }

    pub fn execution_display(payload: &str) -> serde_json::Result<String> {
        let v: serde_json::Value = serde_json::from_str(payload)?;
        Ok(serde_json::json!({"metadata":Self::from_payload(&v),"kind":v.get("kind"),"subtitle":v.get("subtitle"),"targetLabel":v.get("targetLabel"),"holdReason":v.get("holdReason")}).to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn metadata_uses_the_same_post_as_the_reader() {
        let response = json!({ "originalData": { "body": {
            "post": {
                "id": "1",
                "creator": { "name": "作者" },
                "publishedDatetime": "2026-11-20T00:00:00+09:00",
                "updatedDatetime": "2026-11-25T00:00:00+09:00",
                "title": "投稿"
            },
            "data": { "id": "2", "title": "別の投稿", "creator": { "name": "別の作者" } }
        } } });
        let metadata = ExecutionMetadata::from_payload(&response);
        assert_eq!(metadata.author_name.as_deref(), Some("作者"));
        assert_eq!(
            metadata.published_at.as_deref(),
            Some("2026-11-20T00:00:00+09:00")
        );
        assert_eq!(
            metadata.updated_at.as_deref(),
            Some("2026-11-25T00:00:00+09:00")
        );
    }
}
