//! Pixiv OAuth認証のトークン管理（未認証、アクセストークンのみ、または自動更新付きリフレッシュトークン）。

use std::{sync::Arc, time::Duration};

use arc_swap::ArcSwapOption;
use chrono::{DateTime, Utc};
use reqwest::{Client, StatusCode};
use serde::de::DeserializeOwned;
use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;

use crate::downloader::pacing::{self, ApiGate};
use crate::pixiv_api::error::PixivError;
use crate::pixiv_api::models::{
    classify_pixiv_response, read_response_text_limited, PixivResponseStatus, TokenRefreshResult,
};
use log::{debug, info};

/// Pixiv OAuth トークンエンドポイント。
pub const AUTH_TOKEN_URL: &str = "https://oauth.secure.pixiv.net/auth/token";
/// デフォルトのOAuthクライアントID（Pixiv iOSアプリ）。
pub const DEFAULT_CLIENT_ID: &str = "MOBrBDS8blbauoSck0ZfDbtuzpyT";
/// デフォルトのOAuthクライアントシークレット（Pixiv iOSアプリ）。
pub const DEFAULT_CLIENT_SECRET: &str = "lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj";
/// Pixiv認証に使用されるハッシュシークレット。
pub const HASH_SECRET: &str = "28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c";
/// トークンリフレッシュ時に送信されるUser-Agent。
pub const AUTH_USER_AGENT: &str = "PixivAndroidApp/5.0.234 (Android 11; Pixel 5)";

/// アクセストークンのデフォルト有効期限（秒）。
pub const DEFAULT_EXPIRES_IN: u64 = 3600;
/// トークンリフレッシュの安全マージン（秒）。
pub const TOKEN_REFRESH_SAFE_MARGIN: u64 = 300;
const MAX_TOKEN_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

pub(crate) fn oauth_client() -> Result<Client, reqwest::Error> {
    Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        // 資格情報を送る先が変わらないよう、リダイレクトは追わない。
        .redirect(reqwest::redirect::Policy::none())
        .build()
}

fn is_invalid_grant(error: &Value) -> bool {
    // エラーコードが文字列で返る形と、エラーの項目に含まれる形がある。
    std::iter::once(error)
        .chain(
            ["code", "message", "reason", "user_message"]
                .iter()
                .filter_map(|field| error.get(*field)),
        )
        .filter_map(Value::as_str)
        .any(|text| {
            text.split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_')
                .any(|word| word == "invalid_grant")
        })
}

/// 登録と実行時更新は、取得元への問い合わせ間隔と交換の判定を共有する。
pub(crate) async fn exchange_refresh_token<T: DeserializeOwned>(
    client: &Client,
    endpoint: &str,
    refresh_token: &str,
    gate: &ApiGate,
) -> Result<T, PixivError> {
    let request = client
        .post(endpoint)
        .header("User-Agent", AUTH_USER_AGENT)
        .form(&[
            ("client_id", DEFAULT_CLIENT_ID),
            ("client_secret", DEFAULT_CLIENT_SECRET),
            ("grant_type", "refresh_token"),
            ("include_policy", "true"),
            ("refresh_token", refresh_token),
        ]);
    gate.wait().await;
    let response = request.send().await?;
    let status = response.status();
    let retry_after = pacing::retry_after(response.headers());
    let http_rate_limit = status == StatusCode::TOO_MANY_REQUESTS;
    if http_rate_limit {
        // 本文を待つ間も、次の問い合わせを進めない。
        gate.defer(retry_after).await;
    }
    let body = match read_response_text_limited(response, MAX_TOKEN_RESPONSE_BYTES).await {
        Ok((_, body)) => body,
        // 本文が読めなくても、429 だけで取得制限は確定する。
        Err(_) if http_rate_limit => String::new(),
        Err(error) => return Err(error),
    };
    if classify_pixiv_response(status, &body) == PixivResponseStatus::RateLimited {
        if !http_rate_limit {
            gate.defer(retry_after).await;
        }
        return Err(PixivError::RateLimited { body });
    }

    let mut json = serde_json::from_str::<Value>(&body).unwrap_or_default();
    if is_invalid_grant(&json["error"]) || is_invalid_grant(&json["response"]["error"]) {
        return Err(PixivError::InvalidRefreshToken);
    }
    if !status.is_success() {
        crate::pixiv_api::error::log_response_body(
            &format!("pixiv のトークン更新が失敗しました（{status}）"),
            &body,
        );
        return Err(PixivError::ErrResponse { body });
    }

    let payload = json.get_mut("response").map(Value::take).unwrap_or(json);
    serde_json::from_value(payload).map_err(|_| PixivError::UnintelligibleResponse { body })
}

/// 更新に失敗したあと、次にやり直すまで待つ時間。
///
/// 失敗を覚えていなかったころは、待たされていた取得が順に自分でやり直して
/// いた。**同じ失敗を、同時実行の数だけ踏み直す。** 接続の待ち時間は30秒
/// なので、8本走っていれば4分かかってようやく全部が同じ結論に着く。
/// その間ずっと、落ちている相手を叩き続けることにもなる。
const REFRESH_FAILURE_COOLDOWN_SECS: i64 = 30;

/// いまやり直してよいか。`None` は「まだ一度も失敗していない」。
fn refresh_is_cooling_down(last_failure: Option<DateTime<Utc>>, now: DateTime<Utc>) -> bool {
    let Some(failed_at) = last_failure else {
        return false;
    };
    // 時計が巻き戻ることはある。負の差で永久に待たないよう、未来の記録は
    // 「いま失敗した」と同じに扱う。
    let elapsed = now.signed_duration_since(failed_at).num_seconds();
    (0..REFRESH_FAILURE_COOLDOWN_SECS).contains(&elapsed) || elapsed < 0
}

fn token_cache_seconds(expires_in: Option<i64>) -> u64 {
    let advertised_seconds = match expires_in {
        Some(seconds) if seconds > 0 => seconds as u64,
        _ => DEFAULT_EXPIRES_IN,
    };
    // A token whose advertised lifetime is shorter than the safety margin is
    // still usable for the request that obtained it, but must not be cached for
    // a later request. `saturating_sub` also avoids a debug panic/release wrap.
    advertised_seconds.saturating_sub(TOKEN_REFRESH_SAFE_MARGIN)
}

/// トークンマネージャー：未認証、アクセストークンのみ、または自動更新付きリフレッシュトークンを保持します。
pub enum TokenManager {
    /// 認証なし。
    NoAuth,
    /// アクセストークンが提供されている状態。
    AccessToken {
        /// アクセストークン。
        access_token: String,
    },
    /// リフレッシュトークンが提供されている状態。
    RefreshToken {
        /// リフレッシュトークン。
        refresh_token: String,
        /// 現在のアクセストークンとその有効期限。
        access_token_and_expires_at: ArcSwapOption<(String, DateTime<Utc>)>,
        /// 直前に更新へ失敗した時刻。成功したら消す。
        last_failure_at: ArcSwapOption<DateTime<Utc>>,
        /// 更新用ロック。
        update_lock: AsyncMutex<()>,
    },
}

impl TokenManager {
    /// 認証なしのトークンマネージャーを作成します。すべての認証が必要なリクエストは失敗します。
    pub fn new_no_auth() -> Self {
        Self::NoAuth
    }

    /// 既存のアクセストークンからトークンマネージャーを作成します。リフレッシュは行われません。
    pub fn new_from_access_token(access_token: String) -> Self {
        Self::AccessToken { access_token }
    }

    /// リフレッシュトークンからトークンマネージャーを作成します。アクセストークンは必要に応じて取得・更新されます。
    pub fn new_from_refresh_token(refresh_token: String) -> Self {
        Self::RefreshToken {
            refresh_token,
            access_token_and_expires_at: ArcSwapOption::default(),
            last_failure_at: ArcSwapOption::default(),
            update_lock: AsyncMutex::new(()),
        }
    }

    fn try_get_saved_token(
        access_token_and_expires_at: &ArcSwapOption<(String, DateTime<Utc>)>,
    ) -> Result<String, ()> {
        if let Some((access_token, expires_at)) = access_token_and_expires_at.load().as_deref() {
            if *expires_at > Utc::now() {
                return Ok(access_token.clone());
            }
        }
        Err(())
    }

    async fn try_refresh_token(refresh_token: &str) -> Result<(String, DateTime<Utc>), PixivError> {
        let client = oauth_client()?;
        let parsed: TokenRefreshResult =
            exchange_refresh_token(&client, AUTH_TOKEN_URL, refresh_token, &pacing::PIXIV).await?;

        let access_token = parsed.access_token;
        let expires_at = Utc::now() + Duration::from_secs(token_cache_seconds(parsed.expires_in));

        Ok((access_token, expires_at))
    }

    /// 現在のアクセストークンを返します。必要に応じてリフレッシュトークンを使用して更新します。
    pub async fn get_access_token(&self) -> Result<String, PixivError> {
        match self {
            Self::NoAuth => Err(PixivError::NoAuth),
            Self::AccessToken { access_token } => Ok(access_token.clone()),
            Self::RefreshToken {
                access_token_and_expires_at,
                last_failure_at,
                update_lock,
                refresh_token,
            } => {
                // 保存されているトークンの取得を試みる
                if let Ok(access_token) = Self::try_get_saved_token(access_token_and_expires_at) {
                    return Ok(access_token);
                }

                debug!("トークンが設定されていないか期限切れです。リフレッシュを試みます。");

                // トークンが設定されていないか期限切れなので、更新を試みる
                let mut _lock = update_lock.lock().await;

                // 他のスレッドが既にトークンを更新していないか確認
                if let Ok(access_token) = Self::try_get_saved_token(access_token_and_expires_at) {
                    debug!("別のスレッドによってトークンが既に更新されました。");
                    return Ok(access_token);
                }

                // 直前に失敗したばかりなら、ここで折り返す。待っていた取得が
                // 順番に同じ失敗を踏み直すと、同時実行の数だけ時間がかかり、
                // そのあいだ落ちている相手を叩き続けることになる。
                if refresh_is_cooling_down(last_failure_at.load().as_deref().copied(), Utc::now()) {
                    return Err(PixivError::RefreshCoolingDown);
                }

                // トークンのリフレッシュ
                info!("トークンをリフレッシュしています...");
                let refreshed = Self::try_refresh_token(refresh_token).await;
                let (access_token, expires_at) = match refreshed {
                    Ok(pair) => pair,
                    Err(error) => {
                        // 失敗を覚える。**古いトークンは消さない。** 一時的な
                        // 不通で消してしまうと、繋ぎ直すまで何も取れなくなる。
                        last_failure_at.store(Some(Arc::new(Utc::now())));
                        return Err(error);
                    }
                };
                info!(
                    "トークンのリフレッシュに成功しました。有効期限: {}",
                    expires_at
                );
                last_failure_at.store(None);
                access_token_and_expires_at
                    .store(Some(Arc::new((access_token.clone(), expires_at))));
                Ok(access_token)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_auth_returns_error() {
        let tm = TokenManager::new_no_auth();
        let rt = tokio::runtime::Runtime::new().unwrap();
        let result = rt.block_on(tm.get_access_token());
        assert!(matches!(result, Err(PixivError::NoAuth)));
    }

    #[test]
    fn access_token_returns_token() {
        let tm = TokenManager::new_from_access_token("test_token".into());
        let rt = tokio::runtime::Runtime::new().unwrap();
        let result = rt.block_on(tm.get_access_token());
        assert_eq!(result.unwrap(), "test_token");
    }

    #[test]
    fn short_token_lifetimes_expire_immediately_without_underflow() {
        assert_eq!(token_cache_seconds(Some(1)), 0);
        assert_eq!(token_cache_seconds(Some(299)), 0);
        assert_eq!(token_cache_seconds(Some(300)), 0);
        assert_eq!(token_cache_seconds(Some(301)), 1);
    }

    /// 失敗を覚える時間の判定。
    ///
    /// 一度も失敗していなければ待たない。失敗直後は待つ。時間が経てば待たない。
    /// 時計が巻き戻っても、永久に待ち続けない。
    #[test]
    fn the_cooldown_covers_only_the_window_after_a_failure() {
        let now = Utc::now();
        assert!(!refresh_is_cooling_down(None, now));
        assert!(refresh_is_cooling_down(Some(now), now));
        assert!(refresh_is_cooling_down(
            Some(now - chrono::Duration::seconds(REFRESH_FAILURE_COOLDOWN_SECS - 1)),
            now
        ));
        assert!(!refresh_is_cooling_down(
            Some(now - chrono::Duration::seconds(REFRESH_FAILURE_COOLDOWN_SECS)),
            now
        ));
        // 時計が進んだ／巻き戻った場合。未来の記録で永久に待たない。
        assert!(refresh_is_cooling_down(
            Some(now + chrono::Duration::seconds(5)),
            now
        ));
    }

    /// 期限の切れた控えは使わない。まだ生きているものはそのまま返す。
    #[test]
    fn a_saved_token_is_only_reused_while_it_is_still_valid() {
        let now = Utc::now();
        let fresh = ArcSwapOption::from(Some(Arc::new((
            "fresh".to_string(),
            now + chrono::Duration::seconds(60),
        ))));
        assert_eq!(
            TokenManager::try_get_saved_token(&fresh),
            Ok("fresh".to_string())
        );

        let stale = ArcSwapOption::from(Some(Arc::new((
            "stale".to_string(),
            now - chrono::Duration::seconds(1),
        ))));
        assert!(TokenManager::try_get_saved_token(&stale).is_err());

        let empty: ArcSwapOption<(String, DateTime<Utc>)> = ArcSwapOption::default();
        assert!(TokenManager::try_get_saved_token(&empty).is_err());
    }

    /// 失敗した直後は、**通信せずに**折り返す。
    ///
    /// ここで毎回やり直していたころは、待たされていた取得が順番に同じ失敗を
    /// 踏み直していた。この試験は宛先を持たないので、通信に出れば時間切れで
    /// 落ちる - 折り返していることが、返るまでの速さで分かる。
    #[test]
    fn a_recent_failure_is_answered_without_going_out_again() {
        let manager = TokenManager::RefreshToken {
            refresh_token: "token".to_string(),
            access_token_and_expires_at: ArcSwapOption::default(),
            last_failure_at: ArcSwapOption::from(Some(Arc::new(Utc::now()))),
            update_lock: AsyncMutex::new(()),
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        let started = std::time::Instant::now();
        let result = rt.block_on(manager.get_access_token());

        assert!(matches!(result, Err(PixivError::RefreshCoolingDown)));
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "通信に出ている: {:?}",
            started.elapsed()
        );
    }

    /// 生きている控えがあるなら、失敗を覚えていても素通しで返す。
    ///
    /// 覚えているのは「更新に失敗した」ことであって、「使えない」ことではない。
    #[test]
    fn a_valid_token_is_still_returned_while_cooling_down() {
        let manager = TokenManager::RefreshToken {
            refresh_token: "token".to_string(),
            access_token_and_expires_at: ArcSwapOption::from(Some(Arc::new((
                "still-good".to_string(),
                Utc::now() + chrono::Duration::seconds(600),
            )))),
            last_failure_at: ArcSwapOption::from(Some(Arc::new(Utc::now()))),
            update_lock: AsyncMutex::new(()),
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        assert_eq!(
            rt.block_on(manager.get_access_token()).unwrap(),
            "still-good"
        );
    }

    #[test]
    fn missing_or_non_positive_lifetime_uses_the_default() {
        let expected = DEFAULT_EXPIRES_IN - TOKEN_REFRESH_SAFE_MARGIN;
        assert_eq!(token_cache_seconds(None), expected);
        assert_eq!(token_cache_seconds(Some(0)), expected);
        assert_eq!(token_cache_seconds(Some(-1)), expected);
    }
}
