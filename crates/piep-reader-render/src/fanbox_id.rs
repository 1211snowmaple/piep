//! 取得と閲覧で共有する FANBOX の ID の形式。

/// 保存候補の URL 判定と同じく、半角英数字・ハイフン・アンダースコアの 1〜64 文字。
pub fn validate_creator_id(id: &str) -> Result<(), &'static str> {
    if (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        Ok(())
    } else {
        Err("クリエイターIDの形式が正しくありません")
    }
}

/// 投稿 ID は空でない半角数字列。
pub fn validate_post_id(id: &str) -> Result<(), &'static str> {
    if !id.is_empty() && id.bytes().all(|c| c.is_ascii_digit()) {
        Ok(())
    } else {
        Err("投稿IDの形式が正しくありません")
    }
}
