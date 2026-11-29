use serde::{Deserialize, Serialize};

// --- 共通レスポンスラッパー ---
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct FanboxResponse<T> {
    pub body: T,
}

// --- ユーザー情報 ---
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FanboxUser {
    pub user_id: String,
    pub name: String,
    pub icon_url: Option<String>,
}

// --- 投稿（Post） ---
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FanboxPost {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub fee_required: u32,
    #[serde(default)]
    pub excerpt: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,

    // 🛠️【修正1】一覧APIでは "type" が返ってこないため Option に変更
    #[serde(rename = "type")]
    pub post_type: Option<String>,

    // 🛠️【修正2】一覧APIでは "cover" で返ってくることがあるため追加
    pub cover_image_url: Option<String>,
    pub cover: Option<serde_json::Value>,

    pub creator_id: String,
    #[serde(default)]
    pub has_adult_content: bool,
    #[serde(default)]
    pub is_restricted: bool,
    pub published_datetime: String,
    pub updated_datetime: String,
    #[serde(default)]
    pub comment_count: u32,
    #[serde(default)]
    pub like_count: u32,
    pub body: Option<serde_json::Value>, // 投稿本文（投稿タイプによって異なる）
    pub user: Option<FanboxUser>,
    pub next_post: Option<FanboxPostRef>,
    pub prev_post: Option<FanboxPostRef>,
}

// 関連する投稿の参照（Next/Prevなど）
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FanboxPostRef {
    pub id: String,
    pub title: String,
    pub published_datetime: String,
}

// --- リスト表示 / ページネーション用 ---
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FanboxPostList {
    #[serde(default, alias = "posts")]
    pub items: Vec<FanboxPost>,
    #[serde(default)]
    pub next_url: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::FanboxPostList;

    #[test]
    fn post_list_accepts_current_posts_field() {
        let list: FanboxPostList = serde_json::from_value(serde_json::json!({
            "posts": [],
            "nextUrl": "https://api.fanbox.cc/post.listCreator?page=2"
        }))
        .expect("current FANBOX creator list shape should deserialize");

        assert!(list.items.is_empty());
        assert_eq!(
            list.next_url.as_deref(),
            Some("https://api.fanbox.cc/post.listCreator?page=2")
        );
    }
}
