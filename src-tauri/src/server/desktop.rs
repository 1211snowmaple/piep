//! デスクトップ版の側。単独サーバーへの接続と送信。
//!
//! 設定は Rust の側で持つ。画面を開いていないときの自動送信が読むからである。
//! 管理者の鍵は Windows の資格情報マネージャーに置き、設定ファイルには書かない。

use super::store::Role;
use super::sync_send::{
    admin_delete, admin_get, admin_get_if_present, admin_post, admin_put, pair_admin, ClientCache,
    RemoteServer, SendHandle, SendProgress, CANCELED,
};
use crate::{library::protocol::Id, AppState};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::{atomic::AtomicBool, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;

#[path = "desktop_notices.rs"]
mod notices;
pub use notices::{Notice, NoticeTarget};

// ダウンロードの途中で何度も送らないよう、変わってから静かになるのを待つ時間と、
// 失敗のあとに置く間は詳細設定にある（既定 5 分と 15 分）。送るたびに本棚の写しを
// 作るので、すぐには繰り返さない。
const AUTO_SEND_POLL: Duration = Duration::from_secs(30);
/// 起動直後の検索や修復と競わないように待つ。
const AUTO_SEND_STARTUP_DELAY: Duration = Duration::from_secs(2 * 60);
/// 携帯で変えたお気に入りを、単独サーバーへ聞きに行く間隔。
const FAVORITES_POLL: Duration = Duration::from_secs(60);
/// サーバーの棚の読書位置とお気に入りを一度に受け取る件数（サーバーの上限）。
const SHELF_READING_PAGE: usize = 500;
/// 読む画面が位置を書いてから、サーバーへ届けるまで。読み進めている間の書き込みをまとめる。
const READING_SEND_DELAY: Duration = Duration::from_secs(3);
/// 続けて届けるときの間隔。
const READING_SEND_INTERVAL: Duration = Duration::from_secs(20);
/// 起動してから最初に受け渡すまで。前に閉じる直前の位置を届け、携帯で進めた位置を受け取る。
const READING_STARTUP_DELAY: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LastSend {
    pub finished_at: Option<String>,
    pub published_at: Option<String>,
    pub works: Option<i64>,
    pub files_added: Option<i64>,
    pub error: Option<String>,
}

/// サーバーで保存した作品を、最後に受け取ったときの結果。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LastReceived {
    pub at: Option<String>,
    /// 足したか、版を進めたもの。
    pub saved: u64,
    /// 両方で別の版を保存していたので、この棚の版を残したもの。
    pub conflicts: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct DesktopServerSettings {
    pub remote: Option<RemoteServer>,
    pub auto_send: bool,
    pub last_send: LastSend,
    /// 単独サーバーの棚から、携帯の読書位置をどこまで取り込んだか（サーバーの印）。
    pub shelf_reading_cursor: String,
    /// 単独サーバーの棚から、携帯のお気に入りをどこまで取り込んだか（サーバーの印）。
    pub shelf_favorites_cursor: String,
    /// 携帯が変えた監視とコレクションを、どこまで取り込んだか（サーバーの印）。
    pub shelf_edits_cursor: String,
    /// 単独サーバーの棚で保存した作品を、どこまで受け取ったか（サーバーの印）。
    pub shelf_captures_cursor: String,
    pub last_received: LastReceived,
    /// サーバーが配っている棚の写しの、変更の記録の最後の番号（0 は分からない）。これより後に
    /// この棚で変えた作品だけを、携帯の変更との食い違いとして扱う。
    pub shelf_shipped_sequence: i64,
    /// 公開結果で受け取った同期の世代。この世代の印にだけ記録の番号を使う。
    pub shelf_shipped_epoch: Option<Id>,
    /// この棚で読んだ位置を、サーバーの棚へどこまで届けたか（この棚の変更の記録の番号）。
    /// 番号は、届けた写しの同期の世代にだけ使う。
    pub shelf_reading_sent: i64,
    pub shelf_reading_sent_epoch: Option<Id>,
    /// サーバーの知らせを受け取るか。
    pub notices: bool,
    /// 知らせをどこまで受け取ったか。`None` なら、次に聞いた時の位置から始める。
    pub notices_cursor: Option<i64>,
}

/// サーバーの棚のお気に入りの一ページ。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShelfFavoritesPage {
    library_id: crate::library::LibraryId,
    items: Vec<ShelfFavoriteItem>,
    cursor: String,
    more: bool,
}

#[derive(Deserialize)]
struct ShelfEditsPage {
    library_id: crate::library::LibraryId,
    items: Vec<super::phone_edits::KeptEdit>,
    cursor: String,
    more: bool,
}

#[derive(Debug, Deserialize)]
struct ShelfFavoriteItem {
    work: crate::library::LibraryId,
    favorite: bool,
}

/// サーバーの棚の読書位置の一ページ。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShelfReadingPage {
    library_id: crate::library::LibraryId,
    items: Vec<ShelfReadingItem>,
    cursor: String,
    more: bool,
}

#[derive(Debug, Serialize, Deserialize)]
struct ShelfReadingItem {
    work: crate::library::LibraryId,
    position: crate::library::ReadingPosition,
}

/// 送信を頼んだ結果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendAttempt {
    /// 別の送信が動いていて、何もしなかった。
    Busy,
    /// 利用者が止めた。
    Canceled,
    /// 最後まで送った。`generation` は写しを作る前のライブラリの世代である。
    Completed { generation: Option<i64> },
}

/// 自動送信がどこまで届けたか。実際に送った世代だけを覚える。
#[derive(Debug)]
struct AutoSendProgress {
    sent_generation: Option<i64>,
    pending_startup_send: bool,
}

impl Default for AutoSendProgress {
    fn default() -> Self {
        Self {
            sent_generation: None,
            pending_startup_send: true,
        }
    }
}

impl AutoSendProgress {
    fn should_send(&self, quiet: bool, generation: Option<i64>) -> bool {
        self.pending_startup_send || (quiet && generation != self.sent_generation)
    }

    fn after_attempt(&mut self, attempt: SendAttempt, current: Option<i64>) {
        match attempt {
            // 動いている送信は今の世代を含まないかもしれない。送ったことにせず、次の周回で試す。
            SendAttempt::Busy => {}
            // 止めた世代を送り続けない。次に変わったら、また送る。
            SendAttempt::Canceled => {
                self.pending_startup_send = false;
                self.sent_generation = current;
            }
            SendAttempt::Completed { generation } => {
                self.pending_startup_send = false;
                self.sent_generation = generation;
            }
        }
    }

    fn after_failure(&mut self) {
        self.pending_startup_send = false;
    }
}

/// 携帯がお気に入りを変えたと画面へ知らせる係。
type FavoritesListener = Arc<dyn Fn() + Send + Sync>;

pub struct DesktopServer {
    dir: PathBuf,
    settings: Mutex<SettingsState>,
    clients: ClientCache,
    send: SendHandle,
    send_lock: AsyncMutex<()>,
    /// 読む画面が位置を書いたことの合図。
    reading_written: tokio::sync::Notify,
    auto_send_wait: Mutex<Option<(Instant, bool)>>,
    /// 携帯がお気に入りを変えたと画面へ知らせる係。起動の途中で付ける。
    /// Tauri の型を持たせると、試験の実行ファイルにまで画面の部品がつながるので、関数で受け取る。
    favorites_listener: OnceLock<FavoritesListener>,
    notice_listener: OnceLock<notices::NoticeListener>,
    /// 聞くのは一度に一つ。同じ知らせを二度受け取らない。
    notices_lock: AsyncMutex<()>,
    /// 起動してから、一度は知らせを聞けたか。
    notices_caught_up: AtomicBool,
}

#[derive(Clone, Default)]
struct SettingsState {
    saved: DesktopServerSettings,
    recovery: Option<SettingsRecovery>,
}

#[derive(Clone, Copy)]
enum SettingsRecovery {
    Archived,
    NeedsArchive,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectionIssue {
    SettingsUnreadable,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopServerStatus {
    pub remote: Option<RemoteServer>,
    pub connection_issue: Option<ConnectionIssue>,
    pub auto_send: bool,
    pub has_unsent_changes: bool,
    pub auto_send_wait: Option<AutoSendWait>,
    pub send: SendProgress,
    pub last_send: LastSend,
    pub last_received: LastReceived,
    pub notices: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoSendWait {
    pub seconds: u64,
    pub retry: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingDetails {
    pub payload: String,
    pub expires_in_seconds: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairingText {
    version: u32,
    role: Role,
    url: String,
    secret: String,
    fingerprint: Option<String>,
}

fn archive_settings(path: &Path) -> io::Result<()> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(io::Error::other("設定のパスが通常のファイルではありません"));
    }
    let mut index = 0_u64;
    loop {
        let extension = if index == 0 {
            "json.broken".to_owned()
        } else {
            format!("json.{index}.broken")
        };
        let backup = path.with_extension(extension);
        // 退避先を先に確保し、既存の退避ファイルへの上書きを防ぐ。
        match fs::File::create_new(&backup) {
            Ok(file) => drop(file),
            Err(error)
                if error.kind() == ErrorKind::AlreadyExists
                    || fs::symlink_metadata(&backup).is_ok() =>
            {
                index += 1;
                continue;
            }
            Err(error) => return Err(error),
        }
        if let Err(error) = fs::rename(path, &backup) {
            let _ = fs::remove_file(&backup);
            return Err(error);
        }
        log::warn!(
            "読めないサーバーの接続設定を {} に退避しました",
            backup.file_name().unwrap_or_default().to_string_lossy()
        );
        return Ok(());
    }
}

fn load_settings(path: &Path) -> SettingsState {
    match fs::read(path) {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(saved) => {
                return SettingsState {
                    saved,
                    recovery: None,
                }
            }
            Err(error) => log::warn!(
                "サーバーの接続設定を解析できません（{} 行 {} 列）",
                error.line(),
                error.column()
            ),
        },
        Err(error) if error.kind() == ErrorKind::NotFound => return SettingsState::default(),
        Err(error) => log::warn!("サーバーの接続設定を読み込めません: {error}"),
    }
    let recovery = match archive_settings(path) {
        Ok(()) => SettingsRecovery::Archived,
        Err(error) => {
            log::warn!("サーバーの接続設定を退避できません: {error}");
            SettingsRecovery::NeedsArchive
        }
    };
    SettingsState {
        recovery: Some(recovery),
        ..SettingsState::default()
    }
}

fn save_settings(path: &Path, settings: &DesktopServerSettings) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(settings)
        .map_err(|error| format!("設定を記録できません: {error}"))?;
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, bytes).map_err(|error| format!("設定を記録できません: {error}"))?;
    fs::rename(&temporary, path).map_err(|error| format!("設定を確定できません: {error}"))
}

mod credential {
    //! 管理者の鍵は Windows の資格情報マネージャーに、サーバーの URL ごとに置く。
    use crate::credential_manager;
    use crate::library::Fingerprint;
    use crate::server::endpoint::{server_url, ServerUrlScheme};

    /// URL のホストと末尾の区切りはそろえ、前置きのパスの大文字・小文字は区別する。
    pub(super) fn name(url: &str) -> Result<String, String> {
        let raw = url.trim();
        let url = server_url(raw, ServerUrlScheme::HttpsOrLocalHttp)?;
        let prefix = credential_manager::PREFIX;
        if url.path() == "/" {
            // 前置きがなければ、今までの名前で接続を続けられる。
            let legacy_address = raw.trim_end_matches('/').to_ascii_lowercase();
            return Ok(format!("{prefix}/server-admin-token/{legacy_address}"));
        }
        // Windows は資格情報の名前の大小文字を区別しない。前置きは指紋で表す。
        let address = url.as_str().trim_end_matches('/');
        Ok(format!(
            "{prefix}/server-admin-endpoint/{}",
            Fingerprint::of(address.as_bytes())
        ))
    }

    pub fn store(url: &str, token: &str) -> Result<(), String> {
        credential_manager::write(&name(url)?, token.as_bytes())
            .map_err(|_| "サーバーの鍵を資格情報マネージャーに保存できません".to_string())
    }

    pub fn load(url: &str) -> Result<Option<String>, String> {
        let Some(bytes) = credential_manager::read(&name(url)?)
            .map_err(|_| "サーバーの鍵を資格情報マネージャーから読めません".to_string())?
        else {
            return Ok(None);
        };
        String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| "保存されたサーバーの鍵を読み取れません".to_string())
    }

    pub fn delete(url: &str) -> Result<(), String> {
        let Ok(name) = name(url) else {
            // 接続に使えない URL でも、設定から取り除けるようにする。
            return Ok(());
        };
        credential_manager::delete(&name)
            .map_err(|_| "サーバーの鍵を資格情報マネージャーから消せません".to_string())
    }
}

impl DesktopServer {
    pub fn new(app_data: &Path) -> Result<Self, String> {
        let dir = app_data.join("server");
        fs::create_dir_all(&dir)
            .map_err(|error| format!("サーバーの置き場を作れません: {error}"))?;
        let settings = load_settings(&dir.join("settings.json"));
        Ok(Self {
            dir,
            settings: Mutex::new(settings),
            clients: ClientCache::default(),
            send: SendHandle::new(),
            send_lock: AsyncMutex::new(()),
            reading_written: tokio::sync::Notify::new(),
            auto_send_wait: Mutex::new(None),
            favorites_listener: OnceLock::new(),
            notice_listener: OnceLock::new(),
            notices_lock: AsyncMutex::new(()),
            notices_caught_up: AtomicBool::new(false),
        })
    }

    /// 画面へ知らせる係を付ける。
    pub fn set_favorites_listener(&self, listener: FavoritesListener) {
        let _ = self.favorites_listener.set(listener);
    }

    fn notify_favorites(&self) {
        if let Some(listener) = self.favorites_listener.get() {
            listener();
        }
    }

    fn settings(&self) -> DesktopServerSettings {
        self.settings
            .lock()
            .map(|settings| settings.saved.clone())
            .unwrap_or_default()
    }

    fn retry_settings_archive(&self, state: &mut SettingsState) -> Result<(), String> {
        if matches!(state.recovery, Some(SettingsRecovery::NeedsArchive)) {
            match archive_settings(&self.dir.join("settings.json")) {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => return Err(format!("サーバーの接続設定を退避できません: {error}")),
            }
            state.recovery = Some(SettingsRecovery::Archived);
        }
        Ok(())
    }

    fn change_settings(
        &self,
        change: impl FnOnce(&mut DesktopServerSettings),
    ) -> Result<(), String> {
        let mut state = self.settings.lock().map_err(|_| "設定を開けません")?;
        self.retry_settings_archive(&mut state)?;
        let mut next = state.saved.clone();
        change(&mut next);
        save_settings(&self.dir.join("settings.json"), &next)?;
        if next.remote.is_some() {
            state.recovery = None;
        }
        state.saved = next;
        Ok(())
    }

    pub async fn status(&self, app: Option<&AppState>) -> DesktopServerStatus {
        let state = self
            .settings
            .lock()
            .map(|state| state.clone())
            .unwrap_or_default();
        let has_unsent_changes = state.saved.remote.is_some()
            && app
                .and_then(change_generation)
                .is_some_and(|generation| generation > state.saved.shelf_shipped_sequence);
        let auto_send_wait = (state.saved.remote.is_some() && state.saved.auto_send)
            .then(|| self.auto_send_wait.lock().ok().and_then(|wait| *wait))
            .flatten()
            .map(|(at, retry)| AutoSendWait {
                seconds: at.saturating_duration_since(Instant::now()).as_secs(),
                retry,
            });
        DesktopServerStatus {
            remote: state.saved.remote,
            connection_issue: state.recovery.map(|_| ConnectionIssue::SettingsUnreadable),
            auto_send: state.saved.auto_send,
            has_unsent_changes,
            auto_send_wait,
            send: self
                .send
                .progress
                .lock()
                .map(|progress| progress.clone())
                .unwrap_or_default(),
            last_send: state.saved.last_send,
            last_received: state.saved.last_received,
            notices: state.saved.notices,
        }
    }

    fn set_auto_send_wait(&self, wait: Option<(Instant, bool)>) {
        if let Ok(mut current) = self.auto_send_wait.lock() {
            *current = wait;
        }
    }

    /// 携帯の登録文字列を、つないでいる単独サーバーで発行する。
    pub async fn create_reader_pairing(&self) -> Result<PairingDetails, String> {
        let remote = self
            .settings()
            .remote
            .ok_or("単独サーバーにつないでいません")?;
        let token = credential::load(&remote.url)?
            .ok_or("サーバーの鍵がありません。登録し直してください")?;
        let body = admin_post(
            &self.clients,
            &remote,
            &token,
            "pairings",
            &serde_json::json!({ "url": remote.url }),
        )
        .await?;
        let payload = body
            .get("payload")
            .and_then(|value| value.as_str())
            .ok_or("サーバーの応答を読み取れません")?
            .to_string();
        let expires_in_seconds = body
            .get("expiresInSeconds")
            .and_then(|value| value.as_u64())
            .unwrap_or(600);
        Ok(PairingDetails {
            payload,
            expires_in_seconds,
        })
    }
    pub async fn list_remote_devices(&self) -> Result<Vec<serde_json::Value>, String> {
        let remote = self
            .settings()
            .remote
            .ok_or("単独サーバーにつないでいません")?;
        let token = credential::load(&remote.url)?
            .ok_or("サーバーの鍵がありません。登録し直してください")?;
        let body = admin_get(&self.clients, &remote, &token, "devices").await?;
        Ok(body.as_array().cloned().unwrap_or_default())
    }

    pub async fn remote_status(&self) -> Result<serde_json::Value, String> {
        let remote = self
            .settings()
            .remote
            .ok_or("単独サーバーにつないでいません")?;
        let token = credential::load(&remote.url)?
            .ok_or("サーバーの鍵がありません。登録し直してください")?;
        admin_get(&self.clients, &remote, &token, "status").await
    }

    /// デスクトップ版の方が新しければ、サーバーに新しい版を確かめてもらう。当てるのはサーバーの
    /// 更新の時間帯で、携帯が読んでいる最中に止めない。
    async fn update_remote_if_behind(&self) {
        let Ok(status) = self.remote_status().await else {
            return;
        };
        let behind = status["version"]
            .as_str()
            .is_some_and(|version| super::update::is_newer(env!("CARGO_PKG_VERSION"), version));
        // 自動更新を切っているサーバーは、押されるまで変えない。
        if behind && status["update"]["auto"].as_bool() == Some(true) {
            if let Err(error) = self.request_remote_update("update/scheduled").await {
                log::warn!("サーバーの更新を頼めません: {error}");
            }
        }
    }

    /// 新しいバージョンがあるかだけを確かめてもらう。当てはしない。
    pub async fn check_remote_update(&self) -> Result<serde_json::Value, String> {
        let remote = self
            .settings()
            .remote
            .ok_or("単独サーバーにつないでいません")?;
        let token = credential::load(&remote.url)?
            .ok_or("サーバーの鍵がありません。登録し直してください")?;
        admin_post(
            &self.clients,
            &remote,
            &token,
            "update/check",
            &serde_json::json!({}),
        )
        .await
    }

    /// 管理画面へ入る、一度きりのリンクを作る。接続先の URL で開くので、その名前が覚えられる。
    pub async fn admin_link(&self) -> Result<String, String> {
        let remote = self
            .settings()
            .remote
            .ok_or("単独サーバーにつないでいません")?;
        let token = credential::load(&remote.url)?
            .ok_or("サーバーの鍵がありません。登録し直してください")?;
        let ticket = admin_post(
            &self.clients,
            &remote,
            &token,
            "tickets",
            &serde_json::json!({}),
        )
        .await?;
        let path = ticket["path"]
            .as_str()
            .ok_or("サーバーの応答を読めません")?;
        Ok(format!("{}{path}", remote.url.trim_end_matches('/')))
    }

    /// 「サーバーを今すぐ更新」。時間帯を待たない。
    pub async fn update_remote(&self) -> Result<(), String> {
        self.request_remote_update("update").await
    }

    async fn request_remote_update(&self, path: &str) -> Result<(), String> {
        let remote = self
            .settings()
            .remote
            .ok_or("単独サーバーにつないでいません")?;
        let token = credential::load(&remote.url)?
            .ok_or("サーバーの鍵がありません。登録し直してください")?;
        admin_post(&self.clients, &remote, &token, path, &serde_json::json!({})).await?;
        Ok(())
    }

    /// 定期の更新確認に使う取得元の接続を、サーバーに渡す（`share`）・サーバーから消す。
    /// 押されたときだけ行い、棚の送信では運ばない。
    pub async fn set_remote_credentials(&self, source: &str, share: bool) -> Result<(), String> {
        if !crate::auth::saved::SOURCES.contains(&source) {
            return Err("取得元を指定し直してください".into());
        }
        let remote = self
            .settings()
            .remote
            .ok_or("単独サーバーにつないでいません")?;
        let token = credential::load(&remote.url)?
            .ok_or("サーバーの鍵がありません。登録し直してください")?;
        let path = format!("credentials/{source}");
        if share {
            let account = crate::auth::saved::Vault::app().share(source)?.to_json()?;
            admin_put(&self.clients, &remote, &token, &path, &account).await
        } else {
            admin_delete(&self.clients, &remote, &token, &path).await
        }
    }

    /// サーバーの定期の更新確認の設定を変える。
    pub async fn set_remote_updates(
        &self,
        settings: &super::standalone::UpdateSettings,
    ) -> Result<(), String> {
        let remote = self
            .settings()
            .remote
            .ok_or("単独サーバーにつないでいません")?;
        let token = credential::load(&remote.url)?
            .ok_or("サーバーの鍵がありません。登録し直してください")?;
        let body = serde_json::to_value(settings).map_err(|error| error.to_string())?;
        admin_put(&self.clients, &remote, &token, "settings/updates", &body).await
    }

    /// 予定を待たずに、監視している作者とシリーズの新作をサーバーに確かめてもらう。
    pub async fn run_remote_updates(&self, source: &str) -> Result<(), String> {
        let remote = self
            .settings()
            .remote
            .ok_or("単独サーバーにつないでいません")?;
        let token = credential::load(&remote.url)?
            .ok_or("サーバーの鍵がありません。登録し直してください")?;
        let body = serde_json::json!({ "source": source });
        admin_post(&self.clients, &remote, &token, "updates/run", &body).await?;
        Ok(())
    }

    /// 配信中の棚のバックアップを、サーバーに今すぐ一つ作ってもらう。
    pub async fn back_up_remote(&self) -> Result<(), String> {
        let remote = self
            .settings()
            .remote
            .ok_or("単独サーバーにつないでいません")?;
        let token = credential::load(&remote.url)?
            .ok_or("サーバーの鍵がありません。登録し直してください")?;
        admin_post(
            &self.clients,
            &remote,
            &token,
            "backup",
            &serde_json::json!({}),
        )
        .await?;
        Ok(())
    }

    /// 単独サーバーの携帯に、棚を読む許可を付け外しする。
    pub async fn set_remote_shelf_reader(&self, device_id: &str, read: bool) -> Result<(), String> {
        self.set_remote_device(device_id, "shelf", serde_json::json!({ "read": read }))
            .await
    }

    /// 単独サーバーの携帯に、作品の保存を頼む許可を付け外しする。
    pub async fn set_remote_save_requests(
        &self,
        device_id: &str,
        allow: bool,
    ) -> Result<(), String> {
        self.set_remote_device(device_id, "saves", serde_json::json!({ "allow": allow }))
            .await
    }

    async fn set_remote_device(
        &self,
        device_id: &str,
        what: &str,
        body: serde_json::Value,
    ) -> Result<(), String> {
        if device_id.is_empty()
            || !device_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        {
            return Err("端末を指定し直してください".into());
        }
        let remote = self
            .settings()
            .remote
            .ok_or("単独サーバーにつないでいません")?;
        let token = credential::load(&remote.url)?
            .ok_or("サーバーの鍵がありません。登録し直してください")?;
        admin_put(
            &self.clients,
            &remote,
            &token,
            &format!("devices/{device_id}/{what}"),
            &body,
        )
        .await
    }

    pub async fn connect_remote(&self, pairing: &str, device_name: &str) -> Result<(), String> {
        let parsed: PairingText = serde_json::from_str(pairing.trim())
            .map_err(|_| "登録文字列を読み取れません".to_string())?;
        if parsed.version != 2 {
            return Err("この版の登録文字列には対応していません".into());
        }
        if parsed.role != Role::Admin {
            return Err("これは携帯用の登録文字列です。サーバーの piep-server init か admin-pair の出力を貼ってください".into());
        }
        let remote = RemoteServer {
            url: parsed.url,
            fingerprint: parsed.fingerprint,
        };
        // 前の送信が終わるまでは、新しい接続先の送信記録を書き始めない。
        self.send.cancel();
        let _running = self.send_lock.lock().await;
        let next_name = credential::name(&remote.url)?;
        let previous = self.settings().remote;
        let previous_name = previous
            .as_ref()
            .and_then(|old| credential::name(&old.url).ok());
        let reused_name = previous_name.as_deref() == Some(next_name.as_str());

        // 退避できることを確かめてから、一度きりの登録文字列を使う。
        {
            let mut state = self.settings.lock().map_err(|_| "設定を開けません")?;
            self.retry_settings_archive(&mut state)?;
        }
        let token = pair_admin(&self.clients, &remote, &parsed.secret, device_name).await?;
        credential::store(&remote.url, &token)?;
        let result = self.change_settings(|settings| {
            settings.remote = Some(remote.clone());
            settings.last_send = LastSend::default();
            // 別のサーバーの記録の番号は、このサーバーでは意味を持たない。
            settings.shelf_reading_cursor.clear();
            settings.shelf_favorites_cursor.clear();
            settings.shelf_edits_cursor.clear();
            settings.shelf_captures_cursor.clear();
            settings.last_received = LastReceived::default();
            settings.shelf_shipped_sequence = 0;
            settings.shelf_shipped_epoch = None;
            settings.shelf_reading_sent = 0;
            settings.shelf_reading_sent_epoch = None;
            settings.notices_cursor = None;
        });
        if result.is_err() {
            // 別の接続先の鍵は、設定の保存に失敗したときには使われない。
            if !reused_name && credential::delete(&remote.url).is_err() {
                log::warn!("登録に失敗したサーバーの鍵を資格情報マネージャーから消せません");
            }
            return result;
        }

        self.clients.clear();
        if let Some(old) = previous.filter(|_| previous_name.is_some() && !reused_name) {
            // 古い接続先の鍵は、新しい接続先が保存されてから消す。
            if credential::delete(&old.url).is_err() {
                log::warn!("前のサーバーの鍵を資格情報マネージャーから消せません");
            }
        }
        Ok(())
    }

    pub async fn disconnect_remote(&self) -> Result<(), String> {
        self.send.cancel();
        let _running = self.send_lock.lock().await;
        if let Some(remote) = self.settings().remote {
            credential::delete(&remote.url)?;
        }
        self.clients.clear();
        self.change_settings(|settings| {
            settings.remote = None;
            settings.auto_send = false;
            settings.notices = false;
            settings.notices_cursor = None;
            settings.last_send = LastSend::default();
            settings.shelf_reading_cursor.clear();
            settings.shelf_favorites_cursor.clear();
            settings.shelf_edits_cursor.clear();
            settings.shelf_captures_cursor.clear();
            settings.last_received = LastReceived::default();
            settings.shelf_shipped_sequence = 0;
            settings.shelf_shipped_epoch = None;
            settings.shelf_reading_sent = 0;
            settings.shelf_reading_sent_epoch = None;
        })
    }

    pub fn set_auto_send(&self, enabled: bool) -> Result<(), String> {
        self.change_settings(|settings| settings.auto_send = enabled)
    }

    pub fn stop_send(&self) {
        self.send.cancel();
    }

    /// サーバーで保存した作品と、携帯で変えたお気に入りと読書位置を単独サーバーの棚から受け取り、棚へ書く。送信の途中なら何もしない。
    async fn pull_favorites(&self, state: &Arc<AppState>) -> Result<usize, String> {
        let Ok(_running) = self.send_lock.try_lock() else {
            return Ok(0);
        };
        self.pull_favorites_locked(state).await
    }

    /// 送信の鍵を持ったまま呼ぶ。
    ///
    /// 写しを作る前に取り込めば、取り込んだ変更は写しに入る。送信の途中に取り込むと、
    /// 取り込む前の写しが届いて携帯の変更が消えるので、送信と同時には動かさない。
    async fn pull_favorites_locked(&self, state: &Arc<AppState>) -> Result<usize, String> {
        // 作品に付いた位置とお気に入りも取り込めるよう、作品を先に受け取る。受け取れなくても、サーバーは
        // 次に送られた棚へ引き継ぐので、送信は止めない。
        if let Err(error) = self.pull_shelf_captures_locked(state).await {
            log::warn!("サーバーで保存した作品を受け取れません: {error}");
            // つながらない間は繰り返し来るので、同じ理由なら書き直さない。
            if self.settings().last_received.error.as_ref() != Some(&error) {
                self.change_settings(|settings| {
                    settings.last_received = LastReceived {
                        at: Some(chrono::Utc::now().to_rfc3339()),
                        error: Some(error.clone()),
                        ..Default::default()
                    };
                })?;
            }
        }
        // 携帯が棚に書いたお気に入りを読む。
        let applied = match self.pull_shelf_favorites_locked(state).await {
            Ok(applied) => applied.unwrap_or(0),
            Err(error) => {
                log::warn!("携帯のお気に入りをライブラリから取り込めません: {error}");
                0
            }
        };
        // 携帯が棚に書いた読書位置も、同じ機会に取り込む。取り込めなくてもお気に入りは止めない。
        let read = match self.pull_shelf_reading_locked(state).await {
            Ok(read) => read,
            Err(error) => {
                log::warn!("携帯の読書位置を取り込めません: {error}");
                0
            }
        };
        // 取り込んだ後に届ける。携帯が先に読み進めた位置は、この時点でこの棚にある。
        if let Err(error) = self.push_shelf_reading_locked(state).await {
            log::warn!("読書位置をサーバーへ届けられません: {error}");
        }
        let edited = match self.pull_shelf_edits_locked(state).await {
            Ok(edited) => edited,
            Err(error) => {
                log::warn!("携帯で変えた監視とコレクションを取り込めません: {error}");
                0
            }
        };
        if applied > 0 || read > 0 || edited > 0 {
            state.shelf.forget_derived();
            self.notify_favorites();
        }
        Ok(applied)
    }

    /// 単独サーバーの棚で保存した作品を受け取り、この棚へ取り込む。
    async fn pull_shelf_captures_locked(&self, state: &Arc<AppState>) -> Result<(), String> {
        let Ok(library) = state.shelf.library() else {
            return Ok(());
        };
        let Some(remote) = self.settings().remote else {
            return Ok(());
        };
        let Some(token) = credential::load(&remote.url)? else {
            return Ok(());
        };
        let work = self.dir.join("incoming").join("captures");
        let mut cursor = self.settings().shelf_captures_cursor;
        if !cursor
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.'))
        {
            cursor.clear();
        }
        let mut total = crate::library::CaptureAdoption::default();
        loop {
            let Some(received) = super::shelf_captures::receive(
                &self.clients,
                &remote,
                &token,
                Arc::clone(&library),
                &work,
                &cursor,
            )
            .await?
            else {
                return Ok(());
            };
            let adoption = received.adoption;
            total.added += adoption.added;
            total.updated += adoption.updated;
            total.conflicts += adoption.conflicts;
            let saved = total.added + total.updated;
            let happened = saved + total.conflicts > 0;
            let moved = received.cursor != cursor;
            if moved || happened || self.settings().last_received.error.is_some() {
                self.change_settings(|settings| {
                    settings.shelf_captures_cursor = received.cursor.clone();
                    if happened {
                        settings.last_received = LastReceived {
                            at: Some(chrono::Utc::now().to_rfc3339()),
                            saved,
                            conflicts: total.conflicts,
                            error: None,
                        };
                    } else if settings.last_received.error.is_some() {
                        settings.last_received = LastReceived::default();
                    }
                })?;
            }
            if adoption.added + adoption.updated > 0 {
                let shelf = Arc::clone(&library);
                tokio::task::spawn_blocking(move || {
                    if let Err(error) = shelf.sync_search_index(&mut |_, _| {}) {
                        log::error!("受け取った作品を検索の索引へ載せられません: {error}");
                    }
                    crate::commands::library_health::schedule_semantic_sync(shelf);
                })
                .await
                .map_err(|_| "索引の更新が途中で止まりました".to_string())?;
                state.shelf.forget_derived();
                self.notify_favorites();
            }
            if !received.more || !moved {
                return Ok(());
            }
            cursor = received.cursor;
        }
    }

    /// 公開を確認した写しの同期の世代と一致する印にだけ、送った写しの番号を使う。
    fn shipped_for(&self, cursor: &str) -> i64 {
        let epoch = cursor_epoch(cursor);
        let settings = self.settings();
        if epoch.is_some() && epoch == settings.shelf_shipped_epoch.map(Id::get) {
            settings.shelf_shipped_sequence
        } else {
            0
        }
    }

    /// 単独サーバーの棚から、携帯が書いた読書位置を棚へ取り込む。
    ///
    /// サーバーの棚は配る写しなので、写しを入れ替える前に取り込んでおけば携帯の位置は消えない。
    /// 一覧は初めに全部、そのあとは変わった分だけ。どちらの位置が新しいかは書いた時刻で決め、
    /// 同じ位置を何度読んでも二度は書かない。印が別の写しのものならサーバーが初めから返す。
    async fn pull_shelf_reading_locked(&self, state: &Arc<AppState>) -> Result<usize, String> {
        let Ok(library) = state.shelf.library() else {
            return Ok(0);
        };
        let Some(remote) = self.settings().remote else {
            return Ok(0);
        };
        let Some(token) = credential::load(&remote.url)? else {
            return Ok(0);
        };
        // 印はサーバーが作る（数字・英字・`-`・`.` だけ）。それ以外なら初めから読み直す。
        let mut cursor = self.settings().shelf_reading_cursor;
        if !cursor
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.'))
        {
            cursor.clear();
        }
        let mut applied = 0;
        loop {
            let path = format!("shelf/reading?cursor={cursor}&limit={SHELF_READING_PAGE}");
            // 棚を配っていないサーバーには口が無い。携帯も棚へ書いていない。
            let Some(page) = admin_get_if_present(&self.clients, &remote, &token, &path).await?
            else {
                break;
            };
            let page: ShelfReadingPage = serde_json::from_value(page)
                .map_err(|_| "サーバーのライブラリの読書位置を読み取れません".to_string())?;
            if page.library_id != library.id {
                return Err("サーバーのライブラリは、このライブラリの写しではありません".into());
            }
            let shelf = Arc::clone(&library);
            let items = page.items;
            let shipped = self.shipped_for(&page.cursor);
            applied += tokio::task::spawn_blocking(move || {
                let mut applied = 0;
                for item in &items {
                    if crate::commands::shelf::adopt_remote_reading(
                        &shelf,
                        item.work,
                        &item.position,
                        shipped,
                    )? {
                        applied += 1;
                    }
                }
                Ok::<_, String>(applied)
            })
            .await
            .map_err(|error| format!("読書位置を書けません: {error}"))??;
            let next = page.cursor;
            self.change_settings(|settings| settings.shelf_reading_cursor = next.clone())?;
            if !page.more || next == cursor {
                break;
            }
            cursor = next;
        }
        Ok(applied)
    }

    /// この棚で読んだ位置を、サーバーの棚へ届ける。読んだだけでは棚を送り直さないので、これが無いと
    /// 携帯は前に送った時の位置から開く。前に送った写しと前に届けた分より後に、この棚が書いた
    /// 位置だけを送る。届けた件数を返す。
    async fn push_shelf_reading_locked(&self, state: &Arc<AppState>) -> Result<usize, String> {
        let Ok(library) = state.shelf.library() else {
            return Ok(0);
        };
        let settings = self.settings();
        // 配っている写しの世代は、位置を取り込んだときの印で分かる。
        let Some(epoch) =
            cursor_epoch(&settings.shelf_reading_cursor).and_then(|epoch| Id::new(epoch).ok())
        else {
            return Ok(0);
        };
        let Some(remote) = settings.remote.clone() else {
            return Ok(0);
        };
        let Some(token) = credential::load(&remote.url)? else {
            return Ok(0);
        };
        let sent = if settings.shelf_reading_sent_epoch == Some(epoch) {
            settings.shelf_reading_sent
        } else {
            0
        };
        let mut since = sent.max(self.shipped_for(&settings.shelf_reading_cursor));
        let mut delivered = 0;
        loop {
            let shelf = Arc::clone(&library);
            let (items, last, more) =
                tokio::task::spawn_blocking(move || own_readings(&shelf, since))
                    .await
                    .map_err(|error| format!("読書位置を読めません: {error}"))??;
            let Some(last) = last else {
                return Ok(delivered);
            };
            if !items.is_empty() {
                let body = serde_json::json!({ "libraryId": library.id, "items": items });
                admin_post(&self.clients, &remote, &token, "shelf/reading", &body).await?;
                delivered += items.len();
            }
            self.change_settings(|settings| {
                settings.shelf_reading_sent = last;
                settings.shelf_reading_sent_epoch = Some(epoch);
            })?;
            if !more {
                return Ok(delivered);
            }
            since = last;
        }
    }

    /// 読む画面が位置を書いた。少し待ってから、サーバーへ届ける。
    pub fn reading_changed(&self) {
        self.reading_written.notify_one();
    }

    /// 読書位置だけを、サーバーと受け渡す。送信の途中なら何もしない（次の取り込みで届ける）。
    async fn share_reading(&self, state: &Arc<AppState>) -> Result<(), String> {
        if self.settings().remote.is_none() {
            return Ok(());
        }
        let Ok(_running) = self.send_lock.try_lock() else {
            return Ok(());
        };
        if self.pull_shelf_reading_locked(state).await? > 0 {
            state.shelf.forget_derived();
            self.notify_favorites();
        }
        self.push_shelf_reading_locked(state).await.map(drop)
    }

    /// 携帯が変えた監視とコレクションを棚へ取り込む。要求 ID ごとに一度だけ効く。
    /// 前に送ってからこの棚でも変えた監視は、この棚の値を残す。
    async fn pull_shelf_edits_locked(&self, state: &Arc<AppState>) -> Result<usize, String> {
        let Ok(library) = state.shelf.library() else {
            return Ok(0);
        };
        let Some(remote) = self.settings().remote else {
            return Ok(0);
        };
        let Some(token) = credential::load(&remote.url)? else {
            return Ok(0);
        };
        let mut cursor = self.settings().shelf_edits_cursor;
        if !cursor
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.'))
        {
            cursor.clear();
        }
        let mut applied = 0;
        loop {
            let path = format!("shelf/edits?cursor={cursor}&limit={SHELF_READING_PAGE}");
            let Some(page) = admin_get_if_present(&self.clients, &remote, &token, &path).await?
            else {
                return Ok(applied);
            };
            let page: ShelfEditsPage = serde_json::from_value(page)
                .map_err(|_| "サーバーの変更の控えを読み取れません".to_string())?;
            if page.library_id != library.id {
                return Err("サーバーのライブラリは、このライブラリの写しではありません".into());
            }
            let shelf = Arc::clone(&library);
            let items = page.items;
            let shipped = Some(self.shipped_for(&page.cursor)).filter(|sequence| *sequence > 0);
            applied += tokio::task::spawn_blocking(move || {
                let mut applied = 0;
                for item in &items {
                    match shelf.apply_phone_edit(item.request, &item.edit, shipped) {
                        Ok(crate::library_phone_edits::PhoneEditOutcome::Applied) => applied += 1,
                        Ok(_) => {}
                        // この棚では成り立たない変更。飛ばして次へ進む。
                        Err(crate::library::Error::Integrity(error)) => {
                            log::warn!("携帯の変更を取り込めません: {error}");
                        }
                        Err(error) => return Err(error.to_string()),
                    }
                }
                Ok::<_, String>(applied)
            })
            .await
            .map_err(|error| format!("携帯の変更を書けません: {error}"))??;
            let next = page.cursor;
            self.change_settings(|settings| settings.shelf_edits_cursor = next.clone())?;
            if !page.more || next == cursor {
                return Ok(applied);
            }
            cursor = next;
        }
    }

    /// 単独サーバーの棚から、携帯が付け外ししたお気に入りを棚へ取り込む。
    /// 前に送ってからこの棚でも変えた作品はこの棚の値を残す。棚を配っていないサーバー
    /// （口が無い）なら `None`。
    async fn pull_shelf_favorites_locked(
        &self,
        state: &Arc<AppState>,
    ) -> Result<Option<usize>, String> {
        let Ok(library) = state.shelf.library() else {
            return Ok(None);
        };
        let Some(remote) = self.settings().remote else {
            return Ok(None);
        };
        let Some(token) = credential::load(&remote.url)? else {
            return Ok(None);
        };
        let mut cursor = self.settings().shelf_favorites_cursor;
        if !cursor
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.'))
        {
            cursor.clear();
        }
        let mut applied = 0;
        loop {
            let path = format!("shelf/favorites?cursor={cursor}&limit={SHELF_READING_PAGE}");
            let Some(page) = admin_get_if_present(&self.clients, &remote, &token, &path).await?
            else {
                return Ok(None);
            };
            let page: ShelfFavoritesPage = serde_json::from_value(page)
                .map_err(|_| "サーバーのライブラリのお気に入りを読み取れません".to_string())?;
            if page.library_id != library.id {
                return Err("サーバーのライブラリは、このライブラリの写しではありません".into());
            }
            let shelf = Arc::clone(&library);
            let items = page.items;
            let shipped = self.shipped_for(&page.cursor);
            applied += tokio::task::spawn_blocking(move || {
                let mut applied = 0;
                for item in &items {
                    if crate::commands::shelf::adopt_remote_favorite(
                        &shelf,
                        item.work,
                        item.favorite,
                        shipped,
                    )? {
                        applied += 1;
                    }
                }
                Ok::<_, String>(applied)
            })
            .await
            .map_err(|error| format!("お気に入りを書けません: {error}"))??;
            let next = page.cursor;
            self.change_settings(|settings| settings.shelf_favorites_cursor = next.clone())?;
            if !page.more || next == cursor {
                break;
            }
            cursor = next;
        }
        Ok(Some(applied))
    }

    /// 送信を 1 回行う。すでに送っていれば何もしない。
    pub async fn send_once(&self, state: Arc<AppState>) -> Result<SendAttempt, String> {
        let Ok(_running) = self.send_lock.try_lock() else {
            return Ok(SendAttempt::Busy);
        };
        self.send.reset_cancel();
        if let Ok(mut progress) = self.send.progress.lock() {
            *progress = SendProgress {
                running: true,
                phase: "pull".into(),
                ..Default::default()
            };
        }
        let mut generation = None;
        let result = async {
            // 写しに入れるため、携帯の変更を先に取り込む。取り込めなくても送信は止めない。
            if let Err(error) = self.pull_favorites_locked(&state).await {
                log::warn!("携帯のお気に入りを取り込めません: {error}");
            }
            let library = state.shelf.library()?;
            // 写しを作る前の印を覚え、送信中の変更は次に回す。
            generation = change_generation(&state);
            let remote = self
                .settings()
                .remote
                .ok_or("単独サーバーにつないでいません")?;
            let token = credential::load(&remote.url)?
                .ok_or("サーバーの鍵がありません。登録し直してください")?;
            let outgoing = self.dir.join("outgoing").join("shelf");
            self.send
                .update(|progress| progress.phase = "prepare".into());
            let sent = super::shelf_send::send_shelf(
                &self.clients,
                &remote,
                &token,
                library,
                &outgoing,
                &self.send,
            )
            .await?;
            self.change_settings(|settings| {
                settings.shelf_shipped_sequence = sent.shipped_sequence;
                settings.shelf_shipped_epoch = Some(sent.sync_epoch);
            })?;
            Ok::<_, String>(sent)
        }
        .await;
        let finished_at = Some(chrono::Utc::now().to_rfc3339());
        let (phase, record) = match result {
            Ok(sent) => (
                "done",
                LastSend {
                    published_at: finished_at.clone(),
                    finished_at,
                    works: Some(sent.works as i64),
                    files_added: Some(sent.sent as i64),
                    ..Default::default()
                },
            ),
            Err(error) if error == CANCELED => (
                "canceled",
                LastSend {
                    finished_at,
                    error: Some(error),
                    ..Default::default()
                },
            ),
            Err(error) => {
                log::warn!("単独サーバーへの送信に失敗しました: {error}");
                (
                    "failed",
                    LastSend {
                        finished_at,
                        error: Some(error),
                        ..Default::default()
                    },
                )
            }
        };
        if let Ok(mut progress) = self.send.progress.lock() {
            progress.running = false;
            progress.phase = phase.into();
            progress.message = record.error.clone();
        }
        let failed = record.error.clone();
        if phase == "canceled" {
            self.set_auto_send_wait(None);
        }
        self.change_settings(|settings| {
            let mut record = record;
            if record.published_at.is_none() {
                record.published_at = settings.last_send.published_at.clone().or_else(|| {
                    settings
                        .last_send
                        .error
                        .is_none()
                        .then(|| settings.last_send.finished_at.clone())
                        .flatten()
                });
            }
            settings.last_send = record;
        })?;
        if phase == "done" {
            self.update_remote_if_behind().await;
        }
        match failed {
            Some(error) if error == CANCELED => Ok(SendAttempt::Canceled),
            Some(error) => Err(error),
            None => Ok(SendAttempt::Completed { generation }),
        }
    }

    pub fn start_background(self: &Arc<Self>, state: Arc<AppState>) {
        self.start_notices();
        tauri::async_runtime::spawn(share_reading_soon(Arc::clone(self), Arc::clone(&state)));
        let server = Arc::clone(self);
        server.set_auto_send_wait(Some((Instant::now() + AUTO_SEND_STARTUP_DELAY, false)));
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(AUTO_SEND_STARTUP_DELAY).await;
            // 送るものがなくても、デスクトップ版が新しくなったらサーバーを追いつかせる。
            if server.settings().remote.is_some() {
                server.update_remote_if_behind().await;
            }
            // 起動して落ち着いたあとに一度送る。変わっていなければ問い合わせだけで終わる。
            let mut progress = AutoSendProgress::default();
            let mut seen = None;
            let mut changed_at = None;
            let mut retry_at: Option<Instant> = None;
            let mut favorites_at: Option<Instant> = None;
            loop {
                // 自動送信を切っていても、携帯の変更はデスクトップ版へ届ける。
                if server.settings().remote.is_some()
                    && favorites_at.is_none_or(|at| at.elapsed() >= FAVORITES_POLL)
                {
                    favorites_at = Some(Instant::now());
                    if let Err(error) = server.pull_favorites(&state).await {
                        log::debug!("携帯のお気に入りを取り込めません: {error}");
                    }
                }
                let settings = server.settings();
                if settings.auto_send && settings.remote.is_some() {
                    let generation = change_generation(&state);
                    if generation != seen {
                        seen = generation;
                        changed_at = Some(Instant::now());
                    }
                    let now = Instant::now();
                    let quiet_at =
                        changed_at.map(|at| at + crate::advanced_settings::auto_send_quiet());
                    if progress.should_send(true, generation) {
                        let ready_at = if progress.pending_startup_send {
                            now
                        } else {
                            quiet_at.unwrap_or(now)
                        };
                        let next_attempt = ready_at.max(retry_at.unwrap_or(now));
                        server.set_auto_send_wait(Some((next_attempt, retry_at.is_some())));
                    } else {
                        server.set_auto_send_wait(None);
                    }
                    let quiet = quiet_at.is_none_or(|at| now >= at);
                    if retry_at.is_none_or(|at| now >= at)
                        && progress.should_send(quiet, generation)
                    {
                        match server.send_once(Arc::clone(&state)).await {
                            Ok(attempt) => {
                                progress.after_attempt(attempt, generation);
                                retry_at = None;
                            }
                            Err(error) => {
                                progress.after_failure();
                                log::warn!("自動送信に失敗しました: {error}");
                                let retry =
                                    Instant::now() + crate::advanced_settings::auto_send_retry();
                                retry_at = Some(retry);
                                server.set_auto_send_wait(Some((retry, true)));
                            }
                        }
                    }
                } else {
                    server.set_auto_send_wait(None);
                }
                tokio::time::sleep(AUTO_SEND_POLL).await;
            }
        });
    }
}

/// 読む画面を離れてすぐ携帯で開いても続きから読めるよう、位置だけは次の取り込みを待たずに届ける。
async fn share_reading_soon(server: Arc<DesktopServer>, state: Arc<AppState>) {
    tokio::time::sleep(READING_STARTUP_DELAY).await;
    server.reading_changed();
    loop {
        server.reading_written.notified().await;
        tokio::time::sleep(READING_SEND_DELAY).await;
        if let Err(error) = server.share_reading(&state).await {
            log::debug!("読書位置をサーバーへ届けられません: {error}");
        }
        tokio::time::sleep(READING_SEND_INTERVAL).await;
    }
}

/// サーバーの印の頭にある、配っている写しの同期の世代。
fn cursor_epoch(cursor: &str) -> Option<uuid::Uuid> {
    let (epoch, _) = cursor.split_once('.')?;
    uuid::Uuid::parse_str(epoch).ok()
}

/// `since` より後に変わった位置のうち、このデスクトップ版が書いたもの。見た最後の番号と、続きが
/// あるかも返す（何も変わっていなければ番号は `None`）。
#[allow(clippy::type_complexity)]
fn own_readings(
    library: &crate::library::Library,
    since: i64,
) -> Result<(Vec<ShelfReadingItem>, Option<i64>, bool), String> {
    let changes = library
        .reading_changes(since, SHELF_READING_PAGE)
        .map_err(|error| error.to_string())?;
    let own = crate::commands::shelf::desktop_device(library);
    let last = changes.last().map(|(_, sequence)| *sequence);
    let more = changes.len() == SHELF_READING_PAGE;
    let mut items = Vec::new();
    for (work, _) in changes {
        let position = library
            .reading_position(work, library.id)
            .map_err(|error| error.to_string())?;
        // 携帯から取り込んだ位置は、サーバーの棚に元がある。
        if position.device == Some(own) {
            items.push(ShelfReadingItem { work, position });
        }
    }
    Ok((items, last, more))
}

/// 前回の送信以降に棚が変わったかを、自動送信の判断に使う印。
fn change_generation(state: &AppState) -> Option<i64> {
    state.shelf.library().ok()?.change_marker().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn invalid_settings_are_archived_and_reported() {
        let dir = std::env::temp_dir().join(format!("piep-desktop-{}", uuid::Uuid::now_v7()));
        let settings_dir = dir.join("server");
        fs::create_dir_all(&settings_dir).unwrap();
        let settings = settings_dir.join("settings.json");
        let previous = settings_dir.join("settings.json.broken");
        fs::write(&settings, b"{invalid").unwrap();
        fs::write(&previous, b"previous").unwrap();

        let server = DesktopServer::new(&dir).unwrap();
        let status = serde_json::to_value(server.status(None).await).unwrap();
        let settings_remain = settings.exists();
        let previous_contents = fs::read(&previous).unwrap();
        let archived: Vec<_> = fs::read_dir(&settings_dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path != &previous && path.extension().is_some_and(|ext| ext == "broken"))
            .map(|path| fs::read(path).unwrap())
            .collect();
        fs::remove_dir_all(dir).unwrap();

        assert!(!settings_remain);
        assert_eq!(previous_contents, b"previous");
        assert_eq!(archived, [b"{invalid".to_vec()]);
        assert!(status["remote"].is_null());
        assert_eq!(status["connectionIssue"], "settingsUnreadable");
    }

    #[test]
    fn only_positions_written_by_this_desktop_are_sent() {
        use crate::library::{
            Library, LibraryId, ReadingAnchor, ReadingLocation, ReadingUpdate, WorkSave,
        };
        let root = crate::server::tests::TestRoot::created("piep-own-readings");
        let library = Library::create(&root.0.join("shelf")).unwrap();
        let own = crate::commands::shelf::desktop_device(&library);
        let save = |key: &str| {
            library
                .save_readable_work(
                    WorkSave {
                        request: LibraryId::now_v7(),
                        provider: "pixiv",
                        key,
                        route: "test",
                        data: &serde_json::json!({"detail": {"title": key}, "text": "本文"}),
                        assets: vec![],
                    },
                    None,
                )
                .unwrap()
        };
        let read = |saved: &crate::library::CaptureResult, device| {
            library
                .set_reading_position(ReadingUpdate {
                    request: LibraryId::now_v7(),
                    work: saved.entity_id,
                    user: library.id,
                    device,
                    expected: 0,
                    location: Some(ReadingLocation::Source {
                        snapshot: saved.snapshot_id,
                        anchor: ReadingAnchor::Page {
                            page: 0,
                            ratio_ppm: 500_000,
                            line: None,
                        },
                    }),
                    finished: false,
                    reader_pages: Some(1),
                })
                .unwrap();
        };
        let (mine, phone) = (save("1"), save("2"));
        read(&mine, own);
        read(&phone, LibraryId::now_v7());
        let (items, last, more) = own_readings(&library, 0).unwrap();
        assert_eq!(
            items.iter().map(|item| item.work).collect::<Vec<_>>(),
            [mine.entity_id]
        );
        assert!(!more);
        // 見た番号の後には何も無い。携帯の位置の分も進める。
        assert_eq!(last, Some(library.reading_sequence().unwrap()));
        let (items, last, _) = own_readings(&library, last.unwrap()).unwrap();
        assert!(items.is_empty() && last.is_none());
    }

    #[tokio::test]
    async fn missing_settings_are_an_ordinary_disconnection() {
        let dir = std::env::temp_dir().join(format!("piep-desktop-{}", uuid::Uuid::now_v7()));
        let server = DesktopServer::new(&dir).unwrap();
        let status = serde_json::to_value(server.status(None).await).unwrap();
        assert_eq!(fs::read_dir(dir.join("server")).unwrap().count(), 0);
        fs::remove_dir_all(dir).unwrap();

        assert!(status["remote"].is_null());
        assert!(status["connectionIssue"].is_null());
    }

    #[tokio::test]
    async fn connecting_waits_for_sending_before_using_the_pairing() {
        use std::future::Future;
        use std::task::{Context, Poll, Waker};

        let dir = std::env::temp_dir().join(format!("piep-desktop-{}", uuid::Uuid::now_v7()));
        let server = DesktopServer::new(&dir).unwrap();
        let sending = server.send_lock.lock().await;
        let pairing =
            r#"{"version":2,"role":"admin","url":"invalid","secret":"test","fingerprint":null}"#;
        let pending = server.connect_remote(pairing, "試験");
        let mut pending = std::pin::pin!(pending);

        assert_eq!(
            pending
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop())),
            Poll::Pending,
        );
        drop(sending);
        assert!(pending.await.is_err());
        assert!(server.settings().remote.is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn each_server_keeps_its_own_key_name() {
        assert_eq!(
            credential::name("https://Maple.example:8443/"),
            credential::name("https://maple.example:8443")
        );
        assert_ne!(
            credential::name("https://maple.example:8443"),
            credential::name("https://127.0.0.1:8443")
        );
        assert!(credential::name("https://a")
            .unwrap()
            .starts_with("io.github.u1211snowmaple.piep/server-admin-token/"));
        assert!(credential::name("https://Maple.example:443/")
            .unwrap()
            .ends_with("/https://maple.example:443"));
        let uppercase = credential::name("https://Maple.example/Shelf/").unwrap();
        let lowercase = credential::name("https://maple.example/shelf").unwrap();
        assert_ne!(
            uppercase.to_ascii_lowercase(),
            lowercase.to_ascii_lowercase()
        );
        assert_eq!(
            uppercase,
            credential::name("https://maple.example/Shelf").unwrap()
        );
        assert!(credential::name("https://maple.example/Shelf?query").is_err());
    }

    #[test]
    fn the_shipped_number_applies_only_to_the_confirmed_sync_epoch() {
        let dir = std::env::temp_dir().join(format!("piep-desktop-{}", uuid::Uuid::now_v7()));
        let server = DesktopServer::new(&dir).unwrap();
        let epoch = Id::new(uuid::Uuid::now_v7()).unwrap();
        let other = uuid::Uuid::now_v7();
        server
            .change_settings(|settings| {
                settings.shelf_shipped_sequence = 9;
                settings.shelf_shipped_epoch = Some(epoch);
            })
            .unwrap();
        assert_eq!(server.shipped_for(&format!("{}.f.0", epoch.get())), 9);
        assert_eq!(server.shipped_for(&format!("{other}.s.1")), 0);
        assert_eq!(server.shipped_for(""), 0);
        drop(server);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_busy_attempt_does_not_count_as_sent() {
        let mut progress = AutoSendProgress::default();
        assert!(progress.should_send(false, Some(1)));
        // 手で始めた g1 の送信中に g2 へ変わり、自動送信はロックで見送られる。
        progress.after_attempt(SendAttempt::Busy, Some(2));
        assert!(progress.should_send(true, Some(2)));
        progress.after_attempt(
            SendAttempt::Completed {
                generation: Some(2),
            },
            Some(2),
        );
        assert!(!progress.should_send(true, Some(2)));
    }

    #[test]
    fn the_generation_written_during_a_send_is_still_owed() {
        let mut progress = AutoSendProgress::default();
        // g1 の写しを送っている間に g2 になった。
        progress.after_attempt(
            SendAttempt::Completed {
                generation: Some(1),
            },
            Some(2),
        );
        assert!(progress.should_send(true, Some(2)));
    }

    #[test]
    fn a_canceled_generation_waits_for_the_next_change() {
        let mut progress = AutoSendProgress::default();
        progress.after_attempt(SendAttempt::Canceled, Some(3));
        assert!(!progress.should_send(true, Some(3)));
        assert!(progress.should_send(true, Some(4)));
    }

    #[test]
    fn a_failure_keeps_the_generation_owed() {
        let mut progress = AutoSendProgress::default();
        progress.after_failure();
        assert!(!progress.pending_startup_send);
        assert!(progress.should_send(true, Some(1)));
    }
}
