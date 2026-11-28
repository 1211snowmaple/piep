pub(crate) use piep_reader_render::fanbox_post::{into_post, post_mut_or_self, post_or_self};

#[cfg(test)]
mod tests {
    use super::*;
    use piep_reader_render::fanbox_post::post_ref;
    use serde_json::json;
    use serde_json::Value;

    fn post() -> Value {
        json!({
            "id": "9000001",
            "title": "アンケート結果",
            "creatorId": "demo_author_001",
            "body": { "text": "本文" }
        })
    }

    #[test]
    fn accepts_direct_legacy_and_current_post_shapes() {
        for value in [
            post(),
            json!({ "body": post() }),
            json!({ "body": { "post": post() } }),
            json!({ "data": { "result": { "body": { "post": post() } } } }),
        ] {
            assert_eq!(
                post_ref(&value).and_then(|p| p["id"].as_str()),
                Some("9000001")
            );
        }
    }

    #[test]
    fn does_not_mistake_a_post_body_for_a_post() {
        let value = json!({ "body": { "text": "本文" } });
        assert!(post_ref(&value).is_none());
        assert_eq!(post_or_self(&value), &value);
    }

    #[test]
    fn mutable_and_owned_helpers_reach_the_same_post() {
        let mut wrapped = json!({ "body": { "post": post() } });
        post_mut_or_self(&mut wrapped)["localCoverPath"] = json!("./cover.jpg");
        assert_eq!(post_ref(&wrapped).unwrap()["localCoverPath"], "./cover.jpg");

        let owned = into_post(wrapped).unwrap();
        assert_eq!(owned["id"], "9000001");
        assert_eq!(owned["localCoverPath"], "./cover.jpg");
    }
}
