//! 保存・再取り込み・閲覧で共有する、応答から投稿までの経路。

use serde_json::Value;

const WRAPPER_KEYS: [&str; 4] = ["post", "data", "result", "body"];
const MAX_WRAPPER_DEPTH: usize = 8;

fn looks_like_post(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    object.contains_key("id")
        && ["title", "creatorId", "publishedDatetime", "type"]
            .iter()
            .any(|key| object.contains_key(*key))
}

fn locate_post(mut value: &Value, mut enter: impl FnMut(&'static str)) -> Option<&Value> {
    for _ in 0..MAX_WRAPPER_DEPTH {
        if looks_like_post(value) {
            return Some(value);
        }
        let (key, nested) = WRAPPER_KEYS.into_iter().find_map(|key| {
            let nested = value.get(key).filter(|nested| nested.is_object())?;
            Some((key, nested))
        })?;
        enter(key);
        value = nested;
    }
    looks_like_post(value).then_some(value)
}

/// 応答の包みをたどって投稿を借りる。
pub fn post_ref(value: &Value) -> Option<&Value> {
    locate_post(value, |_| {})
}

pub fn post_or_self(value: &Value) -> &Value {
    post_ref(value).unwrap_or(value)
}

fn post_path(value: &Value) -> Option<Vec<&'static str>> {
    let mut path = Vec::new();
    locate_post(value, |key| path.push(key))?;
    Some(path)
}

fn at_path_mut<'a>(mut value: &'a mut Value, path: Vec<&str>) -> &'a mut Value {
    for key in path {
        value = &mut value[key];
    }
    value
}

/// 応答の包みを残したまま投稿を編集する。投稿がなければ入力を返す。
pub fn post_mut_or_self(value: &mut Value) -> &mut Value {
    match post_path(value) {
        Some(path) => at_path_mut(value, path),
        None => value,
    }
}

/// 所有する応答から投稿だけを取り出す。
pub fn into_post(mut value: Value) -> Option<Value> {
    let path = post_path(&value)?;
    Some(at_path_mut(&mut value, path).take())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn all_forms_follow_the_same_envelope_rule() {
        let post = json!({ "id": "1", "type": "article", "body": { "blocks": [] } });
        let other = json!({ "id": "2", "type": "text" });
        let mut nested = post.clone();
        let mut deepest = String::new();
        for _ in 0..MAX_WRAPPER_DEPTH {
            nested = json!({ "body": nested });
            deepest.push_str("/body");
        }
        let overwritten = json!({ "id": "1", "type": "text", "body": { "text": "変更" } });
        for (label, value, pointer) in [
            ("包みなし", post.clone(), Some("")),
            ("body", json!({ "body": post }), Some("/body")),
            (
                "body.post",
                json!({ "body": { "post": post } }),
                Some("/body/post"),
            ),
            (
                "入れ子",
                json!({ "data": { "result": { "body": { "post": post } } }, "status": "ok" }),
                Some("/data/result/body/post"),
            ),
            ("深さの上限", nested.clone(), Some(deepest.as_str())),
            ("深すぎる包み", json!({ "body": nested }), None),
            (
                "キーの優先順",
                json!({ "body": other, "result": other, "data": other, "post": post }),
                Some("/post"),
            ),
            (
                "オブジェクトでない値を飛ばす",
                json!({ "post": [], "data": null, "result": post, "body": other }),
                Some("/result"),
            ),
            (
                "選んだ枝で投稿が見つからない",
                json!({ "post": {}, "body": post }),
                None,
            ),
            (
                "投稿の本文だけ",
                json!({ "body": { "text": "本文" } }),
                None,
            ),
            ("配列", json!([post]), None),
        ] {
            let expected = pointer.and_then(|path| value.pointer(path));
            assert_eq!(post_ref(&value), expected, "{label}");
            assert_eq!(post_or_self(&value), expected.unwrap_or(&value), "{label}");
            assert_eq!(into_post(value.clone()), expected.cloned(), "{label}");

            let mut edited = value.clone();
            *post_mut_or_self(&mut edited) = overwritten.clone();
            let mut expected_edit = value;
            *expected_edit.pointer_mut(pointer.unwrap_or("")).unwrap() = overwritten.clone();
            assert_eq!(edited, expected_edit, "{label}");
        }
    }
}
