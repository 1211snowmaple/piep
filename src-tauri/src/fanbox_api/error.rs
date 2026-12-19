#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum FanboxError {
    #[error("通信エラー: {0}")]
    Reqwest(#[source] reqwest::Error),

    #[error("認証が必要です（セッションが無効または未設定）")]
    NoAuth,

    #[error("FANBOX APIエラー（HTTP {status}）")]
    ApiError { status: u16 },

    #[error("FANBOXのアクセス制限に達しました。時間をおいて再試行してください")]
    RateLimited,

    #[error("FANBOXのアクセス制限（Cloudflare確認）により停止しました。公式サイトと連携状態を確認してください")]
    ChallengeRequired,

    #[error("FANBOXの投稿が見つかりませんでした")]
    NotFound,

    #[error("FANBOX応答の形式を解釈できませんでした: {error}")]
    Serde {
        #[source]
        error: serde_json::Error,
    },

    #[error("{0}")]
    Other(String),
}

impl From<reqwest::Error> for FanboxError {
    fn from(error: reqwest::Error) -> Self {
        // 次ページの URL は取得元から届く。通信エラーの表示や記録にそのまま渡さない。
        Self::Reqwest(error.without_url())
    }
}

impl From<String> for FanboxError {
    fn from(s: String) -> Self {
        Self::Other(s)
    }
}

impl From<&str> for FanboxError {
    fn from(s: &str) -> Self {
        Self::Other(s.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn a_transport_error_does_not_keep_the_request_url() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://{}/?page=fixture-marker",
            listener.local_addr().unwrap()
        );
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            drop(socket);
        });
        let raw = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap()
            .get(url)
            .send()
            .await
            .unwrap_err();
        tokio::time::timeout(Duration::from_secs(1), server)
            .await
            .unwrap()
            .unwrap();
        assert!(raw.url().is_some());
        let converted = FanboxError::from(raw);
        assert!(!converted.to_string().contains("fixture-marker"));
        let FanboxError::Reqwest(error) = converted else {
            panic!("通信エラーの種類が変わりました");
        };
        assert!(error.url().is_none());
    }
}
