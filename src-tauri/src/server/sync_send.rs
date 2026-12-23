//! デスクトップ版から単独サーバーへの接続。管理者の口への問い合わせと、送信の進み具合。
//!
//! 棚の送信そのものは `shelf_send`。取得元の認証情報はこの経路を通らない。

use super::endpoint::{server_url, ServerUrlScheme};
use super::store::{admin_registration_token, random_token, PAIR_NONCE_HEADER};
use super::tls::certificate_fingerprint;
use piep_library_protocol::{PairReply, PairReplyError, Role, API_VERSION};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{watch, OnceCell};

const SHORT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const REQUEST_TIMED_OUT: &str = "サーバーの応答が時間内にありませんでした";

/// 管理者としてつないでいる単独サーバー。鍵は別の場所（資格情報マネージャー）に置く。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteServer {
    pub url: String,
    pub fingerprint: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendProgress {
    pub running: bool,
    /// 台帳の写しを作る段階から、受信先での組み立てと公開の結果までを表示する値。
    pub phase: String,
    /// 今の段に入った時刻。画面が残り時間の目安を出すのに使う。
    pub phase_started_at: Option<String>,
    pub files_total: u64,
    pub files_done: u64,
    pub bytes_total: u64,
    pub bytes_done: u64,
    pub message: Option<String>,
}

#[derive(Clone)]
pub struct SendHandle {
    pub progress: Arc<Mutex<SendProgress>>,
    cancel: watch::Sender<bool>,
}

impl SendHandle {
    pub fn new() -> Self {
        Self {
            progress: Arc::new(Mutex::new(SendProgress::default())),
            cancel: watch::Sender::new(false),
        }
    }

    pub(super) fn update(&self, change: impl FnOnce(&mut SendProgress)) {
        if let Ok(mut progress) = self.progress.lock() {
            let before = progress.phase.clone();
            change(&mut progress);
            if progress.phase != before {
                progress.phase_started_at = Some(chrono::Utc::now().to_rfc3339());
            }
        }
    }

    pub(super) fn cancel(&self) {
        self.cancel.send_replace(true);
    }

    pub(super) fn reset_cancel(&self) {
        self.cancel.send_replace(false);
    }

    pub(super) async fn canceled(&self) {
        let _ = self.cancel.subscribe().wait_for(|&canceled| canceled).await;
    }
}

impl Default for SendHandle {
    fn default() -> Self {
        Self::new()
    }
}

pub const CANCELED: &str = "送信を止めました";

pub(super) fn normalized_base(url: &str) -> String {
    url.trim_end_matches('/').to_string()
}

pub(super) fn net_error(error: reqwest::Error) -> String {
    // 誤り文に URL の問い合わせや鍵が混ざらないよう、種類だけを言う。
    if error.is_timeout() {
        REQUEST_TIMED_OUT.into()
    } else if error.is_connect() {
        "サーバーに接続できません。URL と通信状態を確認してください".into()
    } else {
        format!(
            "サーバーとの通信に失敗しました（{}）",
            error.status().map_or("通信".to_string(), |s| s.to_string())
        )
    }
}

type ClientSlot = Arc<OnceCell<reqwest::Client>>;

/// 同じ接続先と指紋で証明書の確認結果と接続を使い回す。
#[derive(Default)]
pub(super) struct ClientCache {
    current: Mutex<Option<(RemoteServer, ClientSlot)>>,
}

impl ClientCache {
    pub(super) async fn client(&self, remote: &RemoteServer) -> Result<reqwest::Client, String> {
        let slot = {
            let mut current = self
                .current
                .lock()
                .map_err(|_| "サーバーの接続設定を開けません")?;
            match current.as_ref() {
                Some((setting, slot)) if setting == remote => Arc::clone(slot),
                _ => {
                    let slot = Arc::new(OnceCell::new());
                    *current = Some((remote.clone(), Arc::clone(&slot)));
                    slot
                }
            }
        };
        // 別の要求が証明書を確認中でも、クライアントを待つ時間に上限を置く。
        tokio::time::timeout(
            SHORT_REQUEST_TIMEOUT,
            slot.get_or_try_init(|| build_client(remote)),
        )
        .await
        .map_err(|_| REQUEST_TIMED_OUT.to_string())?
        .cloned()
    }

    pub(super) fn clear(&self) {
        if let Ok(mut current) = self.current.lock() {
            *current = None;
        }
    }
}

/// 接続先を確かめて、HTTP クライアントを作る。
///
/// 指紋があれば、その証明書にだけつなぐ（自己署名）。無ければ OS の信頼する CA と
/// ホスト名で検証する。平文の http はこの機械の中だけ許す。
async fn build_client(remote: &RemoteServer) -> Result<reqwest::Client, String> {
    let parsed = server_url(&remote.url, ServerUrlScheme::HttpsOrLocalHttp)?;
    let builder = reqwest::Client::builder()
        // 登録の鍵や本棚の本文を、307/308 の転送先へ再送しない。
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .timeout(SHORT_REQUEST_TIMEOUT)
        .no_proxy();
    if parsed.scheme() == "http" {
        return builder.build().map_err(net_error);
    }
    let Some(fingerprint) = remote.fingerprint.as_deref() else {
        return builder.https_only(true).build().map_err(net_error);
    };
    // 鍵を送る前に証明書の指紋を照らし合わせる。ここでは hello しか呼ばない。
    let probe = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .tls_backend_rustls()
        .tls_danger_accept_invalid_certs(true)
        .tls_info(true)
        .no_proxy()
        .connect_timeout(Duration::from_secs(15))
        .timeout(SHORT_REQUEST_TIMEOUT)
        .build()
        .map_err(net_error)?;
    let response = probe
        .get(format!("{}/api/hello", normalized_base(parsed.as_str())))
        .send()
        .await
        .map_err(net_error)?;
    let certificate = response
        .extensions()
        .get::<reqwest::tls::TlsInfo>()
        .and_then(|info| info.peer_certificate())
        .ok_or("サーバーの証明書を確かめられません")?
        .to_vec();
    if certificate_fingerprint(&certificate) != fingerprint {
        return Err("サーバーの証明書が登録時と違います。接続先を確かめてください".into());
    }
    let pinned = reqwest::Certificate::from_der(&certificate).map_err(net_error)?;
    builder
        .tls_backend_rustls()
        .tls_certs_only([pinned])
        .tls_danger_accept_invalid_hostnames(true)
        .https_only(true)
        .build()
        .map_err(net_error)
}

#[cfg(test)]
#[tokio::test]
async fn the_client_refuses_whitespace_before_building() {
    let remote = RemoteServer {
        url: "https://server.example/a\nb".into(),
        fingerprint: None,
    };
    assert!(build_client(&remote).await.is_err());
}

/// 応答の状態コードを誤りに直す。
///
/// 誤りの文は送信の記録と履歴、ログに残る。中継やサーバーの返す本文を読まず、既知の
/// HTTP 状態コードから案内を作る。要求の断片が本文に返っても記録へ入らない。
pub(super) fn check_status(response: reqwest::Response) -> Result<reqwest::Response, String> {
    use reqwest::StatusCode;

    let status = response.status();
    let note = match status {
        status if status.is_success() => return Ok(response),
        StatusCode::UNAUTHORIZED => {
            return Err("サーバーに登録が残っていません。登録し直してください".into())
        }
        StatusCode::FORBIDDEN => "この登録ではサーバーの操作を行えません",
        StatusCode::NOT_FOUND => "サーバーに指定された機能や記録が見つかりません",
        StatusCode::CONFLICT => "操作が競合しました。サーバーの状態を確認してください",
        StatusCode::PAYLOAD_TOO_LARGE => "要求が大きすぎます",
        StatusCode::TOO_MANY_REQUESTS => "要求が多すぎます。少し待ってからやり直してください",
        status if status.is_server_error() => "サーバーで処理できませんでした",
        _ => "サーバーが要求を断りました",
    };
    Err(format!("{note}（{}）", status.as_u16()))
}

/// 管理者として登録する。一回限りの鍵を、端末の鍵に換える。
pub(super) async fn pair_admin(
    clients: &ClientCache,
    remote: &RemoteServer,
    secret: &str,
    device_name: &str,
) -> Result<String, String> {
    let client = clients.client(remote).await?;
    let base = normalized_base(&remote.url);
    let nonce = random_token(32);
    let result = async {
        let response = client
            .post(format!("{base}/api/pair"))
            .header(PAIR_NONCE_HEADER, nonce.as_str())
            .json(&serde_json::json!({ "secret": secret, "deviceName": device_name }))
            .send()
            .await
            .map_err(|error| (net_error(error), true))?;
        let may_be_registered = response.status().is_server_error();
        let response = check_status(response).map_err(|error| (error, may_be_registered))?;
        response
            .json::<PairReply>()
            .await
            .map_err(|_| ("サーバーの登録応答を読み取れません".to_string(), true))
    }
    .await;
    let reply = match result {
        Ok(reply) => reply,
        Err((error, false)) => return Err(error),
        Err((error, true)) => {
            return recover_admin_registration(&client, &base, secret, &nonce)
                .await
                .ok_or(error);
        }
    };
    reply.validate(Role::Admin).map_err(|error| match error {
        PairReplyError::Role => "この登録文字列は携帯用です",
        PairReplyError::Version => "サーバーの API の版が一致しません",
    })?;
    Ok(reply.token)
}

// 版と役割は、新しい鍵で管理者の状態を読めることと、応答の API 版で照合する。
async fn recover_admin_registration(
    client: &reqwest::Client,
    base: &str,
    secret: &str,
    nonce: &str,
) -> Option<String> {
    let token = admin_registration_token(secret, nonce)?;
    let response = client
        .get(format!("{base}/api/admin/status"))
        .bearer_auth(&token)
        .send()
        .await
        .ok()?;
    if response.status() != reqwest::StatusCode::OK {
        return None;
    }
    let status = response.json::<serde_json::Value>().await.ok()?;
    (status.get("apiVersion").and_then(serde_json::Value::as_u64) == Some(u64::from(API_VERSION)))
        .then_some(token)
}
pub(super) async fn admin_get(
    clients: &ClientCache,
    remote: &RemoteServer,
    token: &str,
    path: &str,
) -> Result<serde_json::Value, String> {
    let client = clients.client(remote).await?;
    let response = client
        .get(format!("{}/api/admin/{path}", normalized_base(&remote.url)))
        .bearer_auth(token)
        .send()
        .await
        .map_err(net_error)?;
    check_status(response)?.json().await.map_err(net_error)
}

/// `admin_get` と同じだが、その口が無い（古いサーバーの）ときは `None` を返す。
pub(super) async fn admin_get_if_present(
    clients: &ClientCache,
    remote: &RemoteServer,
    token: &str,
    path: &str,
) -> Result<Option<serde_json::Value>, String> {
    let client = clients.client(remote).await?;
    let response = client
        .get(format!("{}/api/admin/{path}", normalized_base(&remote.url)))
        .bearer_auth(token)
        .send()
        .await
        .map_err(net_error)?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    check_status(response)?
        .json()
        .await
        .map(Some)
        .map_err(net_error)
}

pub(super) async fn admin_post(
    clients: &ClientCache,
    remote: &RemoteServer,
    token: &str,
    path: &str,
    body: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let client = clients.client(remote).await?;
    let response = client
        .post(format!("{}/api/admin/{path}", normalized_base(&remote.url)))
        .bearer_auth(token)
        .json(body)
        .send()
        .await
        .map_err(net_error)?;
    check_status(response)?.json().await.map_err(net_error)
}

pub(super) async fn admin_delete(
    clients: &ClientCache,
    remote: &RemoteServer,
    token: &str,
    path: &str,
) -> Result<(), String> {
    let client = clients.client(remote).await?;
    let response = client
        .delete(format!("{}/api/admin/{path}", normalized_base(&remote.url)))
        .bearer_auth(token)
        .send()
        .await
        .map_err(net_error)?;
    check_status(response)?;
    Ok(())
}

/// 本文の要らない応答（204）を返す口へ JSON を置く。
pub(super) async fn admin_put(
    clients: &ClientCache,
    remote: &RemoteServer,
    token: &str,
    path: &str,
    body: &serde_json::Value,
) -> Result<(), String> {
    let client = clients.client(remote).await?;
    let response = client
        .put(format!("{}/api/admin/{path}", normalized_base(&remote.url)))
        .bearer_auth(token)
        .json(body)
        .send()
        .await
        .map_err(net_error)?;
    check_status(response)?;
    Ok(())
}

#[cfg(test)]
mod progress_tests {
    use super::SendHandle;

    #[test]
    fn the_start_time_moves_only_when_the_phase_changes() {
        let handle = SendHandle::new();
        let started = || handle.progress.lock().unwrap().phase_started_at.clone();
        assert_eq!(started(), None);

        handle.update(|progress| progress.phase = "manifest".into());
        let manifest = started().expect("段に入った時刻");
        std::thread::sleep(std::time::Duration::from_millis(5));
        handle.update(|progress| progress.files_done += 1);
        assert_eq!(started().as_ref(), Some(&manifest));

        handle.update(|progress| progress.phase = "upload".into());
        assert_ne!(started(), Some(manifest));
    }
}

#[cfg(test)]
mod error_text_tests {
    use super::check_status;
    use axum::http::{Response, StatusCode};

    #[test]
    fn errors_use_the_http_status_and_do_not_copy_the_response_body() {
        let response = Response::builder()
            .status(StatusCode::PAYLOAD_TOO_LARGE)
            .header("content-type", "application/json")
            .body(r#"{"code":"too_large","message":"応答本文の試験用の文字"}"#)
            .unwrap();
        assert_eq!(
            check_status(response.into()).unwrap_err(),
            "要求が大きすぎます（413）",
        );
    }
}
