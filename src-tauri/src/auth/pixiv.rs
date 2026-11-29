use crate::http_body::{read_body_limited, ReadBodyError};
pub use crate::pixiv_api::models::PixivUser;
use crate::pixiv_api::token_manager::{
    oauth_client, AUTH_TOKEN_URL, AUTH_USER_AGENT, DEFAULT_CLIENT_ID, DEFAULT_CLIENT_SECRET,
};
use serde::{Deserialize, Serialize};
use std::error::Error;

const MAX_AUTH_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

async fn bounded_response_text(response: reqwest::Response) -> Result<String, Box<dyn Error>> {
    let body = read_body_limited(response, MAX_AUTH_RESPONSE_BYTES)
        .await
        .map_err(|error| -> Box<dyn Error> {
            match error {
                ReadBodyError::TooLarge => "認証の応答が大きすぎます".into(),
                ReadBodyError::Read(error) => error.into(),
            }
        })?;
    Ok(String::from_utf8(body)?)
}

// **Debug を付けない。** トークンを持つので、`{:?}` 一つでログへ落ちる。
#[derive(Serialize, Deserialize)]
pub struct PixivAuthResponse {
    pub access_token: String,
    pub refresh_token: String,
    pub user: Option<PixivUser>,
}

fn parse_auth_response(text: &str) -> Result<PixivAuthResponse, Box<dyn Error>> {
    let json_value: serde_json::Value = serde_json::from_str(text)?;
    let response = json_value.get("response").unwrap_or(&json_value);
    Ok(serde_json::from_value(response.clone())?)
}

pub async fn login_with_code(
    code: &str,
    code_verifier: &str,
) -> Result<PixivAuthResponse, Box<dyn Error>> {
    let client = oauth_client()?;

    let params = [
        ("client_id", DEFAULT_CLIENT_ID),
        ("client_secret", DEFAULT_CLIENT_SECRET),
        ("grant_type", "authorization_code"),
        ("code", code),
        ("code_verifier", code_verifier),
        (
            "redirect_uri",
            "https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback",
        ),
        ("include_policy", "true"),
    ];

    let res = client
        .post(AUTH_TOKEN_URL)
        .header("User-Agent", AUTH_USER_AGENT)
        .header("App-OS", "ios")
        .header("App-OS-Version", "14.6")
        .form(&params)
        .send()
        .await?;

    let status = res.status();
    if status.is_success() {
        parse_auth_response(&bounded_response_text(res).await?)
    } else {
        // 取得元が返した本文は、記録にも中身を残さない（大きさだけ）。認証の応答は
        // 鍵を含みうるうえ、何が返るかは向こう次第である。利用者が読んでも次に
        // できることは増えない（`PixivError` の他の変種と同じ方針）。
        let err_text = bounded_response_text(res).await?;
        crate::pixiv_api::error::log_response_body(
            &format!("pixiv のログインが失敗しました（{status}）"),
            &err_text,
        );
        Err("pixivとの接続に失敗しました。トークンを取り直してから、もう一度お試しください".into())
    }
}

#[cfg(test)]
mod tests {
    use super::parse_auth_response;

    #[test]
    fn auth_payload_accepts_both_documented_envelopes() {
        for json in [
            r#"{"access_token":"a","refresh_token":"r","user":null}"#,
            r#"{"response":{"access_token":"a","refresh_token":"r","user":null}}"#,
        ] {
            let parsed = parse_auth_response(json).unwrap();
            assert_eq!(parsed.access_token, "a");
            assert_eq!(parsed.refresh_token, "r");
        }
        assert!(parse_auth_response(r#"{"response":{}}"#).is_err());
    }
}
