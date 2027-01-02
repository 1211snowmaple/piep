//! 単独サーバー（`piep-server`）の本体。設定、置き場、待ち受け、コマンド。

#[path = "standalone_backup.rs"]
mod backup;
#[path = "standalone_generations.rs"]
mod generations;
#[path = "standalone_notify.rs"]
mod notify;
#[path = "standalone_shipment.rs"]
pub mod shipment;
#[path = "standalone_updates.rs"]
mod updates;
pub(crate) use backup::{BackupList, BackupSettings, BackupStatus, Backups, Removal};
pub(crate) use notify::{
    tell_from_watchdog, Event, Notifier, NotifyChange, NotifyStatus, NotifyTarget,
};
pub use updates::UpdateSettings;
pub(crate) use updates::{
    parse_time, updates_status, CheckState, SavedWork, Schedule, ScheduledUpdates, SourcePlan,
    UpdatesStatus,
};

use super::admin_assets::ADMIN_ASSETS;
use super::admin_store::TicketKind;
use super::durable::write_atomic;
use super::endpoint::{server_url, ServerUrlScheme};
use super::http::admin_web::command_ticket;
use super::http::{
    admin_router, combined_router, reader_router, AdminWeb, ConnectionInfo, ServerContext,
};
use super::install::{self, InstallOptions};
use super::store::{Role, ServerStore};
use super::tls::{self, TlsMaterial};
use super::update::{
    self, AfterStop, UpdateController, UpdateHistory, UpdateSource, UpdateWindow,
    EXIT_APPLY_UPDATE, EXIT_RESTART,
};
use super::watchdog;
use super::{pairing_payload, DEFAULT_PORT};
use axum::Router;
use hyper_util::rt::TokioTimer;
use serde::Deserialize;
use std::fs::{self, File};
use std::net::{SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const ADMIN_PAIRING_LIFETIME: Duration = Duration::from_secs(30 * 60);
const CONFIG_FILE: &str = "server.toml";
/// 要求の頭を送らずに接続を握り続ける相手を切るまでの時間。
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum TlsSetting {
    /// `tls = "self-signed"`
    Named(String),
    /// `tls = { cert = "...", key = "..." }`
    Files { cert: PathBuf, key: PathBuf },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServerConfig {
    #[serde(default = "default_listen")]
    pub listen: SocketAddr,
    pub admin_listen: Option<SocketAddr>,
    #[serde(default)]
    pub public_url: String,
    pub tls: Option<TlsSetting>,
    pub shelf: Option<ReaderShelfConfig>,
    #[serde(default)]
    pub update: UpdateConfig,
    /// 配信中の棚の毎日のバックアップ。
    backup: Option<backup::BackupConfig>,
    /// 監視している作品・作者・シリーズの定期の確認。
    updates: Option<updates::UpdatesConfig>,
    /// 出来事を知らせる先。
    #[serde(default)]
    notify: Vec<notify::NotifyConfig>,
    /// 置き場の空きがこれを下回ったら知らせる（GB）。0 なら見ない。
    #[serde(default = "default_disk_low")]
    disk_low_gb: u64,
}

fn default_disk_low() -> u64 {
    10
}

/// サーバーの置き場にある棚と、そこを読める端末を明示する。
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReaderShelfConfig {
    pub library_id: crate::library::protocol::Id,
    pub sync_epoch: crate::library::protocol::Id,
    pub generation: Option<crate::library::protocol::Id>,
    #[serde(default)]
    pub readers: std::collections::BTreeMap<String, crate::library::protocol::Id>,
}

impl ReaderShelfConfig {
    /// 配る世代の棚の置き場。
    pub(super) fn root(&self, paths: &ServerPaths) -> Result<PathBuf, String> {
        match self.generation {
            Some(generation) => generations::generation_path(paths, generation),
            None => Ok(paths.shelf()),
        }
    }

    fn open(
        &self,
        paths: &ServerPaths,
        store: Arc<ServerStore>,
    ) -> Result<Arc<super::reader::Context>, String> {
        let root = self.root(paths)?;
        let library = Arc::new(
            crate::library::Library::open_matching(&root, self.library_id.get())
                .map_err(|error| format!("ライブラリを開けません: {error}"))?,
        );
        let authority = Arc::new(super::reader::DeviceAuthority::new(store));
        for (device, subject) in &self.readers {
            authority.grant(device.clone(), self.library_id, *subject)?;
        }
        let context = super::reader::Context::new(library, authority, self.sync_epoch)
            .map_err(|error| error.to_string())?;
        Ok(Arc::new(context))
    }
}

/// 自己更新。`install` で置いたときだけ動く。
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct UpdateConfig {
    /// false なら、デスクトップ版から頼んだときだけ当てる。
    pub auto: bool,
    /// 自動で当てる時間帯（この機械の時刻）。
    pub window: String,
}

impl Default for UpdateConfig {
    fn default() -> Self {
        Self {
            auto: true,
            window: "03:00-06:00".into(),
        }
    }
}

fn default_listen() -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], DEFAULT_PORT))
}

fn listen_addresses_overlap(first: SocketAddr, second: SocketAddr) -> bool {
    let (first_ip, second_ip) = (first.ip(), second.ip());
    first.port() == second.port()
        && (first_ip == second_ip || first_ip.is_unspecified() || second_ip.is_unspecified())
}

impl ServerConfig {
    /// 待ち受けなどの設定を確かめる。
    pub fn validate(&self) -> Result<(), String> {
        self.checked_public_url().map(drop)
    }

    fn normalized(mut self) -> Result<Self, String> {
        self.public_url = self.checked_public_url()?;
        Ok(self)
    }

    /// 設定全体を確かめ、使う公開 URL の表記をそろえる。
    fn checked_public_url(&self) -> Result<String, String> {
        if self
            .admin_listen
            .is_some_and(|admin| listen_addresses_overlap(self.listen, admin))
        {
            return Err(
                "携帯用と管理用の待ち受けが重なっています。アドレスを分けるか、別のポートにしてください"
                    .into(),
            );
        }
        if let Some(TlsSetting::Named(name)) = &self.tls {
            if name != "self-signed" {
                return Err(format!(
                    "{CONFIG_FILE} の tls は \"self-signed\" か cert と key の組にしてください"
                ));
            }
        }
        if self.tls.is_none() {
            for address in std::iter::once(self.listen).chain(self.admin_listen) {
                if !address.ip().is_loopback() {
                    return Err(format!(
                        "{address} で待ち受けるには {CONFIG_FILE} に tls を書いてください。平文で待ち受けられるのは 127.0.0.1 だけです"
                    ));
                }
            }
        }
        UpdateWindow::parse(&self.update.window)?;
        if let Some(backup) = &self.backup {
            backup.plan()?;
        }
        if let Some(updates) = &self.updates {
            updates.schedule()?;
        }
        notify::validate(&self.notify)?;
        public_url_of(&self.public_url)
            .map_err(|error| format!("{CONFIG_FILE} の public_url: {error}"))
    }

    pub fn public_url(&self) -> Option<String> {
        (!self.public_url.is_empty()).then(|| self.public_url.clone())
    }
}

/// 置き場の中の場所。
#[derive(Debug, Clone)]
pub struct ServerPaths {
    pub root: PathBuf,
}

impl ServerPaths {
    pub fn new(root: &Path) -> Result<Self, String> {
        let root = std::path::absolute(root)
            .map_err(|error| format!("置き場のパスを解決できません: {error}"))?;
        Ok(Self { root })
    }
    pub fn config(&self) -> PathBuf {
        self.root.join(CONFIG_FILE)
    }
    /// 管理画面から接続の設定を変える前の写し。
    fn config_previous(&self) -> PathBuf {
        self.root.join("server.toml.previous")
    }
    /// 管理画面から変えた接続の設定を、まだ試している印。立ち上がれたら消す。
    pub fn config_trial(&self) -> PathBuf {
        self.state().join("config-trial")
    }
    /// 配る棚（世代を選んでいないとき）。
    pub fn shelf(&self) -> PathBuf {
        self.root.join("shelf")
    }
    pub fn state(&self) -> PathBuf {
        self.root.join("state")
    }
    pub fn store(&self) -> PathBuf {
        self.state().join("state.db")
    }
    pub fn lock(&self) -> PathBuf {
        self.state().join("server.lock")
    }
    pub fn versions(&self) -> PathBuf {
        self.root.join("versions")
    }
    pub fn version_dir(&self, version: &str) -> PathBuf {
        self.versions().join(version)
    }
    pub fn current_version(&self) -> PathBuf {
        self.state().join("current-version")
    }
    pub fn previous_version(&self) -> PathBuf {
        self.state().join("previous-version")
    }
    pub fn pending_version(&self) -> PathBuf {
        self.state().join("pending-version")
    }
    pub fn update_record(&self) -> PathBuf {
        self.state().join("update.json")
    }
    pub fn update_history(&self) -> PathBuf {
        self.state().join("update-history.json")
    }
    pub fn update_backup(&self) -> PathBuf {
        self.state().join("update-backup")
    }
    pub fn ready_mark(&self) -> PathBuf {
        self.state().join("ready.json")
    }
    pub fn checking_mark(&self) -> PathBuf {
        self.state().join("checking.json")
    }
    pub fn watchdog_log(&self) -> PathBuf {
        self.state().join("watchdog.log")
    }
    pub fn watchdog_lock(&self) -> PathBuf {
        self.state().join("watchdog.lock")
    }
}

pub fn load_config(paths: &ServerPaths) -> Result<ServerConfig, String> {
    let text = fs::read_to_string(paths.config()).map_err(|_| {
        format!(
            "{} がありません。先に piep-server init を実行してください",
            paths.config().display()
        )
    })?;
    let config: ServerConfig = toml::from_str(&text)
        .map_err(|error| format!("{CONFIG_FILE} を読み取れません: {error}"))?;
    config.normalized()
}

/// 管理画面から変える接続の設定。`tls` は `none`・`self-signed`・`files`。
/// 証明書の場所は応答に出さないので、`files` のまま空で送れば今の場所を使う。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectionChange {
    pub listen: String,
    #[serde(default)]
    pub admin_listen: Option<String>,
    #[serde(default)]
    pub public_url: String,
    pub tls: String,
    #[serde(default)]
    pub cert: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
}

fn parse_address(text: &str, what: &str) -> Result<SocketAddr, String> {
    text.trim()
        .parse()
        .map_err(|_| format!("{what}は 127.0.0.1:38777 の形で書いてください"))
}

fn public_url_of(text: &str) -> Result<String, String> {
    if text.is_empty() {
        return Ok(String::new());
    }
    server_url(text, ServerUrlScheme::Https)
        .map(Into::into)
        .map_err(str::to_owned)
}

/// 送られた設定から、次に使う設定を組む。ファイルには書かない。
pub(crate) async fn next_connection(
    current: &ServerConfig,
    running: &[SocketAddr],
    change: ConnectionChange,
) -> Result<ServerConfig, String> {
    let listen = parse_address(&change.listen, "携帯用のアドレス")?;
    let admin_listen = match change.admin_listen.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(text) => Some(parse_address(text, "管理用のアドレス")?),
    };
    let tls = match change.tls.as_str() {
        "none" => None,
        "self-signed" => Some(TlsSetting::Named("self-signed".into())),
        "files" => {
            let field = |value: &Option<String>| {
                value
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .map(PathBuf::from)
            };
            match (field(&change.cert), field(&change.key), &current.tls) {
                (None, None, Some(TlsSetting::Files { cert, key })) => Some(TlsSetting::Files {
                    cert: cert.clone(),
                    key: key.clone(),
                }),
                (Some(cert), Some(key), _) => {
                    if !cert.is_absolute() || !key.is_absolute() {
                        return Err(
                            "証明書と鍵は、ドライブから始まる場所（C:\\… など）で書いてください"
                                .into(),
                        );
                    }
                    Some(TlsSetting::Files { cert, key })
                }
                _ => return Err("証明書と鍵のファイルの場所を書いてください".into()),
            }
        }
        _ => return Err("HTTPS の受け方を選んでください".into()),
    };
    if tls.is_none() {
        if let Some(open) = std::iter::once(listen)
            .chain(admin_listen)
            .find(|address| !address.ip().is_loopback())
        {
            return Err(format!(
                "{open} で待ち受けるには HTTPS が要ります。127.0.0.1 にするか、証明書を選んでください"
            ));
        }
    }
    let next = ServerConfig {
        listen,
        admin_listen,
        public_url: change.public_url,
        tls,
        shelf: current.shelf.clone(),
        update: current.update.clone(),
        backup: current.backup.clone(),
        updates: current.updates.clone(),
        notify: current.notify.clone(),
        disk_low_gb: current.disk_low_gb,
    }
    .normalized()?;
    if let Some(TlsSetting::Files { cert, key }) = &next.tls {
        tls::from_files(cert, key)
            .await
            .map_err(|error| format!("証明書を使えません: {error}"))?;
    }
    // 自分の待ち受けと重なるアドレスは、再起動前には開けない。
    for address in std::iter::once(listen).chain(admin_listen) {
        if running
            .iter()
            .any(|&bound| listen_addresses_overlap(bound, address))
        {
            continue;
        }
        TcpListener::bind(address).map_err(|_| {
            format!(
                "{address} では待ち受けられません。ほかのプログラムが使っているか、サーバーのPC のアドレスではありません"
            )
        })?;
    }
    Ok(next)
}

/// 値だけを差し替え、行の後ろの説明は残す。
fn set_kept(document: &mut toml_edit::DocumentMut, key: &str, mut value: toml_edit::Value) {
    if let Some(old) = document.get(key).and_then(toml_edit::Item::as_value) {
        *value.decor_mut() = old.decor().clone();
    }
    document[key] = toml_edit::Item::Value(value);
}

/// 接続の項目だけを書き換える。説明の行と `[update]` はそのまま残す。
fn connection_text(text: &str, config: &ServerConfig) -> Result<String, String> {
    let mut document: toml_edit::DocumentMut = text
        .parse()
        .map_err(|error| format!("{CONFIG_FILE} を読み取れません: {error}"))?;
    set_kept(&mut document, "listen", config.listen.to_string().into());
    match config.admin_listen {
        Some(address) => set_kept(&mut document, "admin_listen", address.to_string().into()),
        None => {
            document.remove("admin_listen");
        }
    }
    set_kept(
        &mut document,
        "public_url",
        config.public_url.clone().into(),
    );
    match &config.tls {
        None => {
            document.remove("tls");
        }
        Some(TlsSetting::Named(name)) => set_kept(&mut document, "tls", name.clone().into()),
        Some(TlsSetting::Files { cert, key }) => {
            let mut table = toml_edit::InlineTable::new();
            table.insert("cert", cert.display().to_string().into());
            table.insert("key", key.display().to_string().into());
            set_kept(&mut document, "tls", table.into());
        }
    }
    let written = document.to_string();
    let parsed: ServerConfig =
        toml::from_str(&written).map_err(|error| format!("{CONFIG_FILE} を書けません: {error}"))?;
    parsed.validate()?;
    Ok(written)
}

/// 設定の読み取りから差し替えまでを、同じプロセス内のほかの書き手と直列にする。
pub(super) fn edit_config<T>(
    paths: &ServerPaths,
    edit: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    static EDIT: Mutex<()> = Mutex::new(());
    let _edit = EDIT.lock().map_err(|_| "設定を書き換えられません")?;
    edit(&paths.config())
}

pub(super) fn create_config(
    paths: &ServerPaths,
    initial: impl FnOnce() -> Result<String, String>,
) -> Result<(), String> {
    edit_config(paths, |path| {
        if !path.try_exists().map_err(|error| error.to_string())? {
            write_atomic(path, initial()?.as_bytes())?;
        }
        Ok(())
    })
}

/// 前の写しと試行の印を先に残してから設定を差し替える。再起動で立ち上がれなければ前の写しへ戻す。
pub(crate) fn save_connection(paths: &ServerPaths, config: &ServerConfig) -> Result<(), String> {
    edit_config(paths, |path| {
        let text = fs::read_to_string(path)
            .map_err(|error| format!("{CONFIG_FILE} を読めません: {error}"))?;
        let written = connection_text(&text, config)?;
        write_atomic(&paths.config_previous(), text.as_bytes())?;
        write_atomic(&paths.config_trial(), b"")?;
        write_atomic(path, written.as_bytes())
    })
}

/// 試行の印があれば前の設定へ戻し、差し替えを同期できてから印を消す。
fn restore_trial(paths: &ServerPaths) -> Result<bool, String> {
    edit_config(paths, |path| {
        if !paths
            .config_trial()
            .try_exists()
            .map_err(|error| error.to_string())?
        {
            return Ok(false);
        }
        let previous = fs::read(paths.config_previous())
            .map_err(|error| format!("前の接続設定を読めません: {error}"))?;
        write_atomic(path, &previous)?;
        clear_config_trial(paths)?;
        Ok(true)
    })
}

fn clear_config_trial(paths: &ServerPaths) -> Result<(), String> {
    match fs::remove_file(paths.config_trial()) {
        Ok(()) => piep_storage::sync_directory(&paths.state())
            .map_err(|error| format!("試行の印を消したあと同期できません: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("試行の印を消せません: {error}")),
    }
}

const CONFIG_TEMPLATE: &str = r#"# piep-server の設定。説明は docs/guide/05-server.md

listen = "127.0.0.1:38777"   # 読み手（携帯）。これ以外のアドレスには tls が要る
# admin_listen = "127.0.0.1:38778"   # 管理者を別の口に分ける。外へ公開するなら分ける
public_url = ""              # 携帯の登録文字列に載せる https の URL。空なら管理者が登録した URL
# disk_low_gb = 10           # 置き場の空きがこれを下回ったら [[notify]] へ知らせる
# tls = "self-signed"        # または { cert = "...", key = "..." }

# [update]                   # install で置いたときの自己更新
# auto = true                # false ならデスクトップ版から操作したときだけ更新する
# window = "03:00-06:00"     # 自動で更新する時間帯

# [backup]                   # この節を書くと、配信中のライブラリを毎日バックアップする
# enabled = true             # false なら時刻を残したまま止める
# time = "04:00"             # この機械の時刻
# keep = 7                   # ライブラリごとに残す日ごとの写し（1〜30）
# weekly = 4                 # それより古い分から、週ごとに一つ残す数（0〜52）
# after = ["C:\\tools\\send.exe", "{snapshot}"]   # 作った後に動かすコマンド

# [updates]                  # この節を書くと、監視している作品の新作と改稿を確かめて保存する
# enabled = true             # false なら時刻を残したまま止める
# time = "03:00"             # 間隔を数え始める、この機械の時刻。毎回 0〜30 分ずらして始める
#                            # 確認の間隔と 1 日の保存上限は、管理画面の「自動保存」で取得元ごとに決める

# [[notify]]                 # 問題が起きたら知らせる。いくつでも書ける
# kind = "ntfy"              # または "json"、"uptime-kuma"
# url = "https://..."
"#;

/// 登録文字列を作って返す。
fn admin_pairing_text(
    store: &ServerStore,
    url: &str,
    fingerprint: Option<&str>,
) -> Result<String, String> {
    let secret = store.issue_pairing(Role::Admin, ADMIN_PAIRING_LIFETIME)?;
    Ok(pairing_payload(Role::Admin, url, fingerprint, &secret))
}

/// 管理画面だけを出す、この機械の中の口。文言に埋め込むので文字列のマクロで持つ。
macro_rules! local_admin_address {
    () => {
        "127.0.0.1:38778"
    };
}
pub(crate) use local_admin_address;

/// 管理画面だけを出す、この機械の中の口のポート（`local_admin_address!` と同じ）。
const LOCAL_ADMIN_PORT: u16 = 38778;

/// この機械の中の管理の口。画面が書きかけの設定から管理画面の場所を示すのに使う。
pub(crate) const LOCAL_ADMIN_ADDRESS: &str = local_admin_address!();

/// 公開の URL があって管理の口を分けていないとき、管理画面はこの機械の中の口にだけ出す。
/// 外へ出している口にはログイン画面を置かない。
pub(crate) fn local_admin(config: &ServerConfig) -> Option<SocketAddr> {
    (config.admin_listen.is_none()
        && config.public_url().is_some()
        && config.listen.port() != LOCAL_ADMIN_PORT)
        .then(|| SocketAddr::from(([127, 0, 0, 1], LOCAL_ADMIN_PORT)))
}

fn default_admin_url(config: &ServerConfig) -> Option<String> {
    if let Some(local) = local_admin(config) {
        return Some(format!("http://{local}/"));
    }
    let mut address = config.admin_listen.unwrap_or(config.listen);
    // すべてのアドレスで待ち受けているなら、この機械からは 127.0.0.1 で届く。
    if address.ip().is_unspecified() {
        address.set_ip(std::net::Ipv4Addr::LOCALHOST.into());
    }
    address.ip().is_loopback().then(|| {
        let scheme = if config.tls.is_some() {
            "https"
        } else {
            "http"
        };
        format!("{scheme}://{address}/")
    })
}

/// 待ち受けを始めずに TLS の設定と証明書を読み込む。
async fn tls_material(
    paths: &ServerPaths,
    config: &ServerConfig,
) -> Result<Option<TlsMaterial>, String> {
    match &config.tls {
        None => Ok(None),
        Some(TlsSetting::Named(_)) => tls::self_signed(&paths.state().join("tls")).await.map(Some),
        Some(TlsSetting::Files { cert, key }) => tls::from_files(cert, key).await.map(Some),
    }
}

pub async fn command_init(data: &Path, url: Option<String>) -> Result<String, String> {
    let paths = ServerPaths::new(data)?;
    fs::create_dir_all(paths.state()).map_err(|error| format!("置き場を作れません: {error}"))?;
    create_config(&paths, || Ok(CONFIG_TEMPLATE.into()))?;
    command_admin_pair(data, url, false).await
}

/// 管理者は 1 台だけで、登録すると前の管理者が接続できなくなる。動いている本拠を
/// 誤って締め出さないよう、すでに管理者がいれば `replace` を求める。
pub async fn command_admin_pair(
    data: &Path,
    url: Option<String>,
    replace: bool,
) -> Result<String, String> {
    let paths = ServerPaths::new(data)?;
    let config = load_config(&paths)?;
    let store = ServerStore::open(&paths.store())?;
    if !replace && store.has_admin()? {
        return Err(ADMIN_EXISTS.to_string());
    }
    let url = url
        .or_else(|| config.public_url())
        .or_else(|| default_admin_url(&config))
        .ok_or("このサーバーへデスクトップ版から届く URL を --url で指定してください")?;
    let url = server_url(&url, ServerUrlScheme::HttpsOrLocalHttp)?;
    let material = tls_material(&paths, &config).await?;
    let fingerprint = material
        .as_ref()
        .and_then(|material| material.fingerprint.as_deref());
    admin_pairing_text(&store, url.as_str(), fingerprint)
}

fn command_status(data: &Path) -> Result<String, String> {
    let paths = ServerPaths::new(data)?;
    let config = load_config(&paths)?;
    let store = ServerStore::open(&paths.store())?;
    let devices = store.list_devices()?;
    let mut lines = vec![
        format!("版: {}", update::VERSION),
        format!("読み手の口: {}", config.listen),
        format!(
            "管理の口: {}",
            config
                .admin_listen
                .map(|address| address.to_string())
                .or_else(|| local_admin(&config)
                    .map(|address| format!("{address}（管理画面だけ・この PC の中）")))
                .unwrap_or_else(|| "読み手と同じ".to_string())
        ),
        format!(
            "ライブラリの世代: {}",
            store
                .meta("generation")?
                .unwrap_or_else(|| "まだ送られていません".into())
        ),
        format!(
            "最後の確定: {}",
            store.meta("committed_at")?.unwrap_or_else(|| "-".into())
        ),
        format!("端末: {} 台", devices.len()),
    ];
    if let Some(backup) = backup::last_result(&paths) {
        lines.push(format!("バックアップ: {backup}"));
    }
    if update::is_managed(&paths) {
        let record = update::UpdateRecord::load(&paths);
        lines.push(format!(
            "更新: {} 最後の確認 {} 最新 {}",
            if config.update.auto {
                "自動"
            } else {
                "頼まれたときだけ"
            },
            record.last_checked_at.as_deref().unwrap_or("-"),
            record.latest.as_deref().unwrap_or("-"),
        ));
        if let Some(error) = record.last_error {
            lines.push(format!("更新の問題: {error}"));
        }
    }
    for device in devices {
        lines.push(format!(
            "  {} {} 最後の接続 {}",
            device.role.as_str(),
            device.name,
            device.last_seen_at.as_deref().unwrap_or("-")
        ));
    }
    Ok(lines.join("\n"))
}

const NO_SHELF: &str = "このサーバーはまだライブラリを受け取っていません";

/// 結果の文と、写しも後のコマンドもうまくいったか。
fn command_backup(paths: &ServerPaths) -> Result<(String, bool), String> {
    let config = load_config(paths)?;
    let plan = backup::Plan::from_config(config.backup.as_ref())?;
    let shelf = config.shelf.as_ref().ok_or(NO_SHELF)?;
    Ok(backup::command(paths, shelf, &plan)?.describe())
}

fn command_restore(
    paths: &ServerPaths,
    snapshot: Option<&Path>,
    skip_backup: bool,
) -> Result<String, String> {
    let Some(snapshot) = snapshot else {
        let shelf = load_config(paths)?.shelf.ok_or(NO_SHELF)?;
        let names = backup::names(paths, shelf.library_id.get())?;
        return Ok(if names.is_empty() {
            "残っているバックアップはありません。".into()
        } else {
            format!(
                "残っているバックアップ（新しい順）:\n  {}\n\n戻すには、サーバーを止めてから --snapshot に名前を指定してください。",
                names.join("\n  ")
            )
        });
    };
    let restored = generations::restore(paths, snapshot, skip_backup)?;
    let mut lines = vec![format!(
        "{} の時点に戻しました。サーバーを起動してください。",
        restored.source.display()
    )];
    if let Some(kept) = restored.kept {
        lines.push(format!(
            "戻す前のライブラリは {} に控えました。",
            kept.display()
        ));
    }
    Ok(lines.join("\n"))
}

/// 組み立て済みのサーバー。テストと `serve` の両方で使う。
pub struct StandaloneParts {
    pub context: Arc<ServerContext>,
}

pub fn assemble(
    paths: &ServerPaths,
    public_url: Option<String>,
    material: Option<&TlsMaterial>,
) -> Result<StandaloneParts, String> {
    fs::create_dir_all(paths.state()).map_err(|error| format!("置き場を作れません: {error}"))?;
    let store = Arc::new(ServerStore::open(&paths.store())?);
    let context = ServerContext::new(store, paths.root.clone(), public_url, material);
    Ok(StandaloneParts { context })
}

/// 口を 1 つ、終わるまで動かす。
pub async fn run_listener(
    address: SocketAddr,
    tls: Option<axum_server::tls_rustls::RustlsConfig>,
    router: Router,
    handle: axum_server::Handle<SocketAddr>,
) -> Result<(), String> {
    if tls.is_none() && !address.ip().is_loopback() {
        return Err(format!("{address} は平文で待ち受けられません"));
    }
    let listener = TcpListener::bind(address)
        .map_err(|error| format!("{address} で待ち受けられません: {error}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("{address} を設定できません: {error}"))?;
    let service = router.into_make_service_with_connect_info::<SocketAddr>();
    let served = match tls {
        Some(config) => {
            let mut server = axum_server::from_tcp_rustls(listener, config)
                .map_err(|error| format!("{address} で待ち受けられません: {error}"))?
                .handle(handle);
            server
                .http_builder()
                .http1()
                .timer(TokioTimer::new())
                .header_read_timeout(HEADER_READ_TIMEOUT);
            server.serve(service).await
        }
        None => {
            let mut server = axum_server::from_tcp(listener)
                .map_err(|error| format!("{address} で待ち受けられません: {error}"))?
                .handle(handle);
            server
                .http_builder()
                .http1()
                .timer(TokioTimer::new())
                .header_read_timeout(HEADER_READ_TIMEOUT);
            server.serve(service).await
        }
    };
    served.map_err(|error| format!("{address} の待ち受けが止まりました: {error}"))
}

/// `hello` に応答したら、棚の台帳を読む前に検査開始の印を書く。
/// 応答の期限を切り分けつつ、台帳に異常があれば確定前に前の版へ戻せる。
async fn report_ready(
    paths: &ServerPaths,
    config: &ServerConfig,
    check: impl FnOnce(&Path) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    let address = config.admin_listen.unwrap_or(config.listen);
    let host = match address.ip() {
        std::net::IpAddr::V4(ip) if ip.is_unspecified() => "127.0.0.1".to_string(),
        std::net::IpAddr::V6(ip) if ip.is_unspecified() => "[::1]".to_string(),
        std::net::IpAddr::V6(ip) => format!("[{ip}]"),
        std::net::IpAddr::V4(ip) => ip.to_string(),
    };
    let scheme = if config.tls.is_some() {
        "https"
    } else {
        "http"
    };
    let url = format!("{scheme}://{host}:{}/api/hello", address.port());
    // 自分自身への問い合わせなので、証明書は問わない。
    let client = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|error| format!("自己確認の準備ができません: {error}"))?;
    let started = std::time::Instant::now();
    loop {
        let answered = match client.get(&url).send().await {
            Ok(response) if response.status().is_success() => response
                .json::<serde_json::Value>()
                .await
                .is_ok_and(|hello| hello.get("apiVersion").is_some()),
            _ => false,
        };
        if answered {
            break;
        }
        if started.elapsed() > Duration::from_secs(50) {
            return Err(format!("{url} が応答しません"));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    // 配っている棚の台帳を検査する。まだ棚を受け取っていなければ検査する物は無い。
    let Some(shelf) = &config.shelf else {
        return watchdog::write_ready_mark(&paths.ready_mark());
    };
    let database = shelf.root(paths)?.join("library.db");
    watchdog::write_ready_mark(&paths.checking_mark())?;
    tokio::task::spawn_blocking(move || check(&database))
        .await
        .map_err(|error| format!("DB の検査が異常終了しました: {error}"))??;
    watchdog::write_ready_mark(&paths.ready_mark())
}

fn check_database(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let connection =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|error| format!("DB を開けません: {error}"))?;
    let result: String = connection
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(|error| format!("DB を検査できません: {error}"))?;
    if result == "ok" {
        Ok(())
    } else {
        Err(format!("DB が壊れています: {result}"))
    }
}

/// 起動が確定したら、前回との違いを更新の履歴と記録に足す。
fn note_started(paths: &ServerPaths, store: &ServerStore) -> Option<(Event, String)> {
    if !UpdateHistory::reconcile(paths, update::VERSION, chrono::Utc::now()) {
        return None;
    }
    let history = UpdateHistory::load(paths);
    history.entries.first().map(|entry| {
        let detail = format!("{} → {}", entry.from.as_deref().unwrap_or("不明"), entry.to);
        store.audit(
            "update",
            match entry.result.as_str() {
                "failed" => "更新に失敗して戻した",
                "rolled_back" => "前の版へ戻した",
                _ => "更新した",
            },
            "サーバー",
            None,
            entry.result != "failed",
            Some(&detail),
        );
        if entry.result == "failed" {
            (
                Event::SelfUpdateFailed,
                format!("{detail}。前の版で動いています"),
            )
        } else {
            (Event::SelfUpdated, detail)
        }
    })
}

pub(crate) fn connection_info(config: &ServerConfig) -> ConnectionInfo {
    ConnectionInfo {
        listen: config.listen.to_string(),
        admin_listen: config.admin_listen.map(|address| address.to_string()),
        public_url: config.public_url(),
        local_admin: local_admin(config).map(|address| address.to_string()),
        tls: match &config.tls {
            None => "none",
            Some(TlsSetting::Named(_)) => "self-signed",
            Some(TlsSetting::Files { .. }) => "files",
        },
    }
}

/// 管理画面の一度きりのリンクを出す。アカウントがなければ作成、あればログインの券にする。
pub fn command_admin_setup(data: &Path, url: Option<String>) -> Result<String, String> {
    let paths = ServerPaths::new(data)?;
    let config = load_config(&paths)?;
    let store = ServerStore::open(&paths.store())?;
    let kind = if store.admin_account()?.is_some() {
        TicketKind::Login
    } else {
        TicketKind::Setup
    };
    admin_link(&config, &store, url, kind)
}

/// パスワードの再設定のリンクを出す。再設定すると、今のログインはすべて切れる。
fn command_admin_password(data: &Path, url: Option<String>) -> Result<String, String> {
    let paths = ServerPaths::new(data)?;
    let config = load_config(&paths)?;
    let store = ServerStore::open(&paths.store())?;
    admin_link(&config, &store, url, TicketKind::Setup)
}

fn admin_link(
    config: &ServerConfig,
    store: &ServerStore,
    url: Option<String>,
    kind: TicketKind,
) -> Result<String, String> {
    if store.admin_web_disabled() {
        return Err("管理画面は止めてあります。admin-web --enable で戻してください".into());
    }
    let base = url
        .or_else(|| default_admin_url(config))
        .ok_or("このサーバーへブラウザから届く URL を --url で指定してください")?;
    let ticket = command_ticket(store, Some(&base), kind)?;
    Ok(format!(
        "{}/admin/#ticket={ticket}",
        base.trim_end_matches('/')
    ))
}

/// 管理画面を止める、または戻す。
fn command_admin_web(data: &Path, enable: bool) -> Result<(), String> {
    let paths = ServerPaths::new(data)?;
    let store = ServerStore::open(&paths.store())?;
    store.set_admin_web_disabled(!enable)?;
    if !enable {
        store.delete_admin_sessions_except(None)?;
    }
    store.audit(
        "login",
        if enable {
            "管理画面の再開"
        } else {
            "管理画面の停止"
        },
        "サーバーのコマンド",
        None,
        true,
        None,
    );
    Ok(())
}

/// 本体。終了コードを返す。`EXIT_APPLY_UPDATE` なら、見張り役が新しい版へ切り替える。
/// `EXIT_RESTART` なら、管理画面から頼まれたので立ち上げ直す。
async fn command_run(data: &Path) -> Result<i32, String> {
    let paths = ServerPaths::new(data)?;
    let _lock = lock_server(&paths)?;
    match run_locked(paths.clone(), check_database).await {
        Err(error) => {
            let (action, message, restored) = match restore_trial(&paths) {
                Ok(false) => return Err(error),
                Ok(true) => (
                    "接続の設定を前に戻した",
                    format!("{error}。前の接続設定へ戻しました"),
                    true,
                ),
                Err(restore_error) => (
                    "接続の設定を戻す処理に失敗した",
                    format!("{error}。接続の設定を戻す処理に失敗しました: {restore_error}"),
                    false,
                ),
            };
            if let Ok(store) = ServerStore::open(&paths.store()) {
                store.audit("system", action, "サーバー", None, restored, Some(&message));
            }
            Err(message)
        }
        ok => ok,
    }
}

/// 待ち受けの起動と配信する棚の選択を、同じ置き場で直列化する。
fn lock_server(paths: &ServerPaths) -> Result<File, String> {
    try_lock_server(paths)?.ok_or_else(|| {
        "この置き場は piep-server が使用中です。停止してからやり直してください".into()
    })
}

/// 置き場を取る。ほかの piep-server が使っていれば `None`。
fn try_lock_server(paths: &ServerPaths) -> Result<Option<File>, String> {
    fs::create_dir_all(paths.state()).map_err(|error| format!("置き場を作れません: {error}"))?;
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(paths.lock())
        .map_err(|error| format!("置き場を確保できません: {error}"))?;
    match lock.try_lock() {
        Ok(()) => Ok(Some(lock)),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(error)) => Err(format!("置き場を確保できません: {error}")),
    }
}

async fn run_locked(
    paths: ServerPaths,
    check: impl FnOnce(&Path) -> Result<(), String> + Send + 'static,
) -> Result<i32, String> {
    // 試行中の印は、見張り役がこの版の準備完了を受理するまで残る。
    let update_trial =
        update::read_version_file(&paths.pending_version()).as_deref() == Some(update::VERSION);
    // 送られた棚を組み終えていれば、設定を読む前に配る棚をそれへ切り替える。
    let published = {
        let paths = paths.clone();
        tokio::task::spawn_blocking(move || shipment::apply_pending(&paths))
            .await
            .map_err(|error| error.to_string())?
    };
    let config = load_config(&paths)?;
    let backup_plan = backup::Plan::from_config(config.backup.as_ref())?;
    let update_schedule = config
        .updates
        .as_ref()
        .map(updates::UpdatesConfig::schedule)
        .transpose()?
        .unwrap_or_default();
    let material = tls_material(&paths, &config).await?;
    let parts = assemble(&paths, config.public_url(), material.as_ref())?;
    let tls_config = material.map(|material| material.config);
    let mut served = None;
    let mut saves = None;
    let mut apps = None;
    if let Some(settings) = &config.shelf {
        let shelf = settings.open(&paths, Arc::clone(&parts.context.store))?;
        served = Some(Arc::clone(shelf.library()));
        saves = Some(shelf.take_saves(Arc::clone(&parts.context.store)));
        apps = Some(shelf.open_inbox(Arc::clone(&parts.context.store)));
        shelf.take_edits(Arc::clone(&parts.context.store));
        shelf.take_epubs(
            Arc::clone(&parts.context.store),
            paths.state().join("epubs"),
        )?;
        parts.context.set_reader_shelf(shelf)?;
    }
    let store = Arc::clone(&parts.context.store);
    let notifier = Notifier::start(&config.notify, apps, Box::new(move || store.server_name()))?;
    parts.context.set_notifier(Arc::clone(&notifier));
    let shipments = Arc::new(shipment::ShelfShipments::new(paths.clone(), served.clone()));
    shipments.set_notifier(Arc::clone(&notifier));
    parts
        .context
        .set_shipments(paths.clone(), Arc::clone(&shipments));
    let handle = axum_server::Handle::new();
    let restart = Arc::new(AtomicBool::new(false));
    // 送られた棚を組み終えたら立ち上げ直して配る（見張り役がいるときだけ。いなければ手で）。
    if update::is_managed(&paths) {
        let stop_handle = handle.clone();
        let requested = Arc::clone(&restart);
        shipments.set_restart(Arc::new(move || {
            requested.store(true, Ordering::SeqCst);
            stop_handle.graceful_shutdown(Some(Duration::from_secs(5)));
        }));
    }
    // 外へ公開している口にログイン画面を置かない。
    let local = local_admin(&config);
    let web_here =
        config.admin_listen.is_some() || config.public_url().is_none() || local.is_some();
    if web_here {
        let web = AdminWeb::new(ADMIN_ASSETS, paths.clone(), connection_info(&config));
        // 立ち上げ直してくれる見張り役がいるときだけ、管理画面から再起動できる。
        if update::is_managed(&paths) {
            let stop_handle = handle.clone();
            let requested = Arc::clone(&restart);
            web.set_restart(Box::new(move || {
                requested.store(true, Ordering::SeqCst);
                stop_handle.graceful_shutdown(Some(Duration::from_secs(5)));
            }));
        }
        parts.context.set_admin_web(web);
    }

    parts.context.set_starting(true);
    let mut tasks = tokio::task::JoinSet::new();
    match config.admin_listen {
        Some(admin_address) => {
            let read = reader_router(Arc::clone(&parts.context));
            let admin = admin_router(Arc::clone(&parts.context));
            tasks.spawn(run_listener(
                config.listen,
                tls_config.clone(),
                read,
                handle.clone(),
            ));
            tasks.spawn(run_listener(
                admin_address,
                tls_config,
                admin,
                handle.clone(),
            ));
            log::info!("待ち受け: 読み手 {} / 管理 {admin_address}", config.listen);
        }
        None => {
            let router = if config.public_url().is_none() {
                admin_router(Arc::clone(&parts.context))
            } else {
                combined_router(Arc::clone(&parts.context))
            };
            tasks.spawn(run_listener(
                config.listen,
                tls_config,
                router,
                handle.clone(),
            ));
            log::info!("待ち受け: {}", config.listen);
            if let Some(local) = local {
                // 開けなくても携帯は困らないので、サーバーは止めない。
                let admin = admin_router(Arc::clone(&parts.context));
                let local_handle = handle.clone();
                tasks.spawn(async move {
                    if let Err(error) = run_listener(local, None, admin, local_handle).await {
                        log::warn!("この機械の中の管理画面を出せません: {error}");
                    }
                    Ok(())
                });
                log::info!("管理画面: http://{local}/admin/（この機械の中だけ）");
            }
        }
    }
    let updates = if update::is_managed(&paths) {
        let stop_handle = handle.clone();
        let controller = UpdateController::new(
            paths.clone(),
            UpdateSource::fixed(),
            config.update.clone(),
            Box::new(move || stop_handle.graceful_shutdown(Some(Duration::from_secs(5)))),
        )?;
        Some(controller)
    } else {
        None
    };
    let ready = async {
        report_ready(&paths, &config, check).await?;
        if update_trial {
            let pending = paths.pending_version();
            while pending.try_exists().map_err(|error| error.to_string())? {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
        Ok(())
    };
    tokio::pin!(ready);
    let stop_handle = handle.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            stop_handle.graceful_shutdown(Some(Duration::from_secs(5)));
        }
    });
    let mut starting = true;
    let mut result = Ok(());
    let mut backup_task = None;
    let (backup_stop, backup_stopped) = tokio::sync::oneshot::channel();
    let mut backup_stopped = Some(backup_stopped);
    let mut updates_task = None;
    let (updates_stop, updates_stopped) = tokio::sync::oneshot::channel();
    let mut updates_stopped = Some(updates_stopped);
    while !tasks.is_empty() {
        let step = tokio::select! {
            biased;
            joined = tasks.join_next() => match joined {
                Some(Ok(result)) => result,
                Some(Err(error)) => Err(format!("待ち受けが異常終了しました: {error}")),
                None => break,
            },
            ready = &mut ready, if starting => {
                starting = false;
                if let Err(error) = &ready {
                    log::error!("起動の確認に失敗しました: {error}");
                }
                ready.map(|()| {
                    if let Err(error) = confirm_config_trial(&paths, &config) {
                        log::error!("接続設定の試行を確定できません: {error}");
                    }
                    let updated = note_started(&paths, &parts.context.store);
                    notifier.tell(Event::ServerStarted, format!("版 {}", update::VERSION));
                    for (event, text) in published.clone().into_iter().chain(updated) {
                        notifier.tell(event, text);
                    }
                    notifier.watch_space(&paths, config.disk_low_gb);
                    if let (Some(library), Some(stop)) = (&served, backup_stopped.take()) {
                        let backups = Arc::new(Backups::new(
                            Arc::clone(library), paths.clone(), backup_plan.clone(), Arc::clone(&notifier),
                        ));
                        parts.context.set_backups(Arc::clone(&backups));
                        backup_task = Some(tokio::spawn(backup::run(backups, stop)));
                    }
                    if let (Some(library), Some(desk), Some(stop)) =
                        (&served, saves.take(), updates_stopped.take())
                    {
                        let scheduled = Arc::new(ScheduledUpdates::new(
                            Arc::clone(library),
                            &paths.root,
                            &paths.state(),
                            update_schedule,
                            Arc::clone(&parts.context.vault),
                        ));
                        parts.context.set_updates(Arc::clone(&scheduled));
                        let _ = desk.paths.set(paths.clone());
                        let _ = desk.updates.set(Arc::clone(&scheduled));
                        updates_task = Some(tokio::spawn(updates::run(scheduled, desk, Arc::clone(&notifier), stop)));
                    }
                    // 起動試行中は、次の更新を準備して待機中の印を書き換えない。
                    if let Some(controller) = &updates {
                        parts.context.set_update(Arc::clone(controller));
                        tokio::spawn(Arc::clone(controller).run(Some(Arc::clone(&shipments))));
                    }
                    parts.context.set_starting(false);
                })
            }
        };
        if let Err(error) = step {
            starting = false;
            handle.shutdown();
            if result.is_ok() {
                result = Err(error);
            }
        }
    }
    let _ = updates_stop.send(());
    let _ = backup_stop.send(());
    if let Some(task) = updates_task {
        let _ = task.await;
    }
    if let Some(task) = backup_task {
        let _ = task.await;
    }
    result?;
    let Some(after) = updates.and_then(|controller| controller.take_after_stop()) else {
        return Ok(if restart.load(Ordering::SeqCst) {
            EXIT_RESTART
        } else {
            0
        });
    };
    // 口を閉じたあとなので、もう誰も書かない。
    let version = match after {
        AfterStop::Apply(version) => {
            update::back_up_databases(&paths)?;
            version
        }
        // 新しい版で書いた DB は古い版で開けないことがあるので、更新の前の写しへ戻す。
        AfterStop::RollBack(version) => {
            // このプロセスの状態DBや本棚の接続はまだ開いている。DBの復元は
            // 終了を待った見張り役に任せ、Windowsで開いたDBを置き換えない。
            watchdog::request_rollback(&paths, &version)?;
            return Ok(EXIT_RESTART);
        }
    };
    write_atomic(&paths.pending_version(), version.as_bytes())?;
    log::info!("版 {version} へ切り替えるので止まります");
    Ok(EXIT_APPLY_UPDATE)
}

fn confirm_config_trial(paths: &ServerPaths, config: &ServerConfig) -> Result<(), String> {
    edit_config(paths, |_| {
        // 起動の確認中に保存された別の接続設定には、試行の印を残す。
        if paths
            .config_trial()
            .try_exists()
            .map_err(|error| error.to_string())?
        {
            let current = load_config(paths)?;
            if current.listen == config.listen
                && current.admin_listen == config.admin_listen
                && current.public_url == config.public_url
                && current.tls == config.tls
            {
                clear_config_trial(paths)?;
            }
        }
        Ok(())
    })
}

const ADMIN_EXISTS: &str = "管理者はすでに登録されています。新しく登録すると、今の管理者は接続できなくなります。管理者の PC を入れ替えるとき、または今の PC の接続を解除したあとだけ、--replace を付けて実行してください。";

const USAGE: &str = "piep-server <command>

  install [--data <dir>] [--expose proxy|direct] [--url <url>] [--no-task]
                                         置き場所と出し方を尋ね、起動時に動くよう登録して動かす
                                         （引数なしで開いたときもこれ）
  uninstall                              起動時の登録を消して止める。置き場所は消さない
  init --data <dir> [--url <url>]        置き場と設定だけを作り、管理者用の登録文字列を出す
  serve --data <dir>                     サーバーを動かす（落ちたら立ち上げ直す）
  admin-pair --data <dir> [--url <url>] [--replace]
                                         管理者用の登録文字列を出し直す。管理者がいるときは
                                         --replace が要る。使うと今の管理者は接続できなくなる
  admin-setup --data <dir> [--url <url>] 管理画面の一度きりのリンクを出す。管理者がまだいなければ、
                                         そのリンクで作る。30 分有効
  admin-password --data <dir> [--url <url>]
                                         パスワードを決め直すリンクを出す。決め直すと今のログインは切れる
  admin-web --data <dir> --enable|--disable
                                         管理画面を戻す、または止める
  status --data <dir>                    状態を出す
  backup --data <dir>                    配信中のライブラリのバックアップを今すぐ作る。動いているサーバーにも頼める
  restore --data <dir> [--snapshot <名前か場所>] [--skip-backup]
                                         停止中のサーバーで、配信するライブラリをバックアップの時点に戻す。
                                         --snapshot を省くと、残っているバックアップの名前を出す
  test-notify --data <dir>               [[notify]] のすべての送り先へ、試しの通知を送る
  stage-library --data <dir> --shelf <dir>
                                         検証済みのライブラリの写しを用意し、世代の UUID を出す
  activate-library --data <dir> --generation <UUID>
                                         停止中のサーバーで配信する写しを選ぶ
  --version                              版を出す

--url はデスクトップ版からこのサーバーへ届く URL。127.0.0.1 だけで待ち受けていて、
別の機械からつなぐなら、トンネルやリバースプロキシの URL を指定する。
--no-task は起動の仕組みを自分で用意するときに指定する。";

#[derive(Default)]
struct Arguments {
    command: String,
    data: Option<PathBuf>,
    url: Option<String>,
    expose: Option<install::Exposure>,
    no_task: bool,
    pause: bool,
    replace: bool,
    enable: bool,
    disable: bool,
    shelf: Option<PathBuf>,
    snapshot: Option<PathBuf>,
    skip_backup: bool,
    generation: Option<crate::library::protocol::Id>,
}

fn take_argument_value<'a>(
    argument: &str,
    already_set: bool,
    values: &mut impl Iterator<Item = &'a str>,
) -> Result<&'a str, String> {
    if already_set {
        return Err(format!("{argument} は一度だけ指定してください"));
    }
    values
        .next()
        .filter(|value| !value.is_empty() && !value.starts_with("--"))
        .ok_or_else(|| format!("{argument} に値を指定してください"))
}

fn parse_arguments(args: &[String]) -> Result<Arguments, String> {
    let mut iter = args.iter().map(String::as_str);
    // 引数なしはエクスプローラーから開いたとき。
    let mut parsed = Arguments {
        command: iter.next().unwrap_or("install").into(),
        pause: args.is_empty(),
        ..Arguments::default()
    };
    while let Some(argument) = iter.next() {
        match argument {
            "--data" => {
                let value = take_argument_value(argument, parsed.data.is_some(), &mut iter)?;
                parsed.data = Some(value.into());
            }
            "--url" => {
                let value = take_argument_value(argument, parsed.url.is_some(), &mut iter)?;
                parsed.url = Some(value.into());
            }
            "--expose" => {
                let value = take_argument_value(argument, parsed.expose.is_some(), &mut iter)?;
                parsed.expose = Some(install::parse_exposure(value)?);
            }
            "--no-task" => parsed.no_task = true,
            "--pause" => parsed.pause = true,
            "--replace" => parsed.replace = true,
            "--enable" => parsed.enable = true,
            "--disable" => parsed.disable = true,
            "--shelf" if parsed.command == "stage-library" => {
                let value = take_argument_value(argument, parsed.shelf.is_some(), &mut iter)?;
                parsed.shelf = Some(value.into());
            }
            "--snapshot" if parsed.command == "restore" => {
                let value = take_argument_value(argument, parsed.snapshot.is_some(), &mut iter)?;
                parsed.snapshot = Some(value.into());
            }
            "--skip-backup" if parsed.command == "restore" => parsed.skip_backup = true,
            "--generation" if parsed.command == "activate-library" => {
                let value = take_argument_value(argument, parsed.generation.is_some(), &mut iter)?;
                parsed.generation = Some(
                    serde_json::from_value(serde_json::Value::String(value.into()))
                        .map_err(|error| format!("ライブラリの世代が不正です: {error}"))?,
                );
            }
            _ => return Err(USAGE.to_string()),
        }
    }
    Ok(parsed)
}

fn required_data(parsed: &Arguments) -> Result<&Path, String> {
    parsed.data.as_deref().ok_or_else(|| USAGE.to_string())
}

/// 登録文字列は、この画面にだけ出す。記録には残さない。
/// 入れたあとの管理画面の入口。この機械のブラウザで開けば、管理者のアカウントを作れる。
fn print_admin_link(link: &str) {
    println!();
    println!("管理画面は、この PC のブラウザで次のリンクを開くと使えます。");
    println!("はじめて開くと、管理者の名前とパスワードを決めます。30 分有効で、一度だけ使えます。");
    println!();
    println!("{link}");
}

fn print_pairing(payload: &str) {
    println!("デスクトップ版の「設定 → サーバー → サーバーに接続」に貼り付けてください。");
    println!("30 分有効で、一度だけ使えます。人に見せないでください。");
    println!();
    println!("{payload}");
}

/// `piep-server` の入口。プロセスの終了コードを返す。
pub async fn main_from_args(args: Vec<String>) -> i32 {
    match args.first().map(String::as_str) {
        Some("--version") => {
            println!("{}", update::VERSION);
            return 0;
        }
        Some("--help") => {
            println!("{USAGE}");
            return 0;
        }
        // CI が、できた配布物を組み込みの鍵で確かめる。
        Some("verify-package") => {
            let verified = match (args.get(1), args.get(2)) {
                (Some(package), Some(signature)) => {
                    update::verify_package_file(Path::new(package), Path::new(signature))
                }
                _ => Err(USAGE.to_string()),
            };
            return match verified {
                Ok(()) => 0,
                Err(error) => {
                    eprintln!("{error}");
                    1
                }
            };
        }
        _ => {}
    }
    let run = async {
        let parsed = parse_arguments(&args)?;
        match parsed.command.as_str() {
            "install" => {
                let pause = parsed.pause;
                // 管理者権限で開き直した窓は、終わると閉じる。結果を読めるよう止める。
                let mut again = args.clone();
                if !again.iter().any(|argument| argument == "install") {
                    again.insert(0, "install".into());
                }
                if !again.iter().any(|argument| argument == "--pause") {
                    again.push("--pause".into());
                }
                let options = InstallOptions {
                    data: parsed.data,
                    url: parsed.url,
                    expose: parsed.expose,
                    no_task: parsed.no_task,
                };
                if let Some(done) = install::command_install(options, &again, pause).await? {
                    print_pairing(&done.pairing);
                    if let Some(link) = done.admin_link {
                        print_admin_link(&link);
                    }
                    install::finish_install(pause);
                }
                Ok(0)
            }
            "uninstall" => {
                let again = vec!["uninstall".to_string(), "--pause".to_string()];
                if install::command_uninstall(&again)? {
                    install::finish_install(parsed.pause);
                }
                Ok(0)
            }
            "init" => {
                let payload = command_init(required_data(&parsed)?, parsed.url.clone()).await?;
                print_pairing(&payload);
                Ok(0)
            }
            "stage-library" => {
                let paths = ServerPaths::new(required_data(&parsed)?)?;
                let shelf = parsed.shelf.ok_or_else(|| USAGE.to_string())?;
                let generation =
                    tokio::task::spawn_blocking(move || generations::stage(&paths, &shelf))
                        .await
                        .map_err(|error| error.to_string())??;
                println!("{}", generation.get());
                Ok(0)
            }
            "activate-library" => {
                let paths = ServerPaths::new(required_data(&parsed)?)?;
                let generation = parsed.generation.ok_or_else(|| USAGE.to_string())?;
                tokio::task::spawn_blocking(move || generations::activate(&paths, generation))
                    .await
                    .map_err(|error| error.to_string())??;
                println!(
                    "配信するライブラリに {} を指定しました。サーバーを起動してください。",
                    generation.get()
                );
                Ok(0)
            }
            "backup" => {
                let paths = ServerPaths::new(required_data(&parsed)?)?;
                let (text, ok) = tokio::task::spawn_blocking(move || command_backup(&paths))
                    .await
                    .map_err(|error| error.to_string())??;
                if !ok {
                    return Err(text);
                }
                println!("{text}");
                Ok(0)
            }
            "test-notify" => {
                let paths = ServerPaths::new(required_data(&parsed)?)?;
                let (text, ok) = notify::command_test(&paths).await?;
                println!("{text}");
                Ok(i32::from(!ok))
            }
            "restore" => {
                let paths = ServerPaths::new(required_data(&parsed)?)?;
                let text = tokio::task::spawn_blocking(move || {
                    command_restore(&paths, parsed.snapshot.as_deref(), parsed.skip_backup)
                })
                .await
                .map_err(|error| error.to_string())??;
                println!("{text}");
                Ok(0)
            }
            "admin-pair" => {
                let payload =
                    command_admin_pair(required_data(&parsed)?, parsed.url.clone(), parsed.replace)
                        .await?;
                if parsed.replace {
                    println!("この文字列で登録すると、今の管理者は接続できなくなります。");
                }
                print_pairing(&payload);
                Ok(0)
            }
            "admin-setup" => {
                let link = command_admin_setup(required_data(&parsed)?, parsed.url.clone())?;
                println!("このリンクをブラウザで開いてください。30 分有効で、一度だけ使えます。人に見せないでください。");
                println!();
                println!("{link}");
                Ok(0)
            }
            "admin-password" => {
                let link = command_admin_password(required_data(&parsed)?, parsed.url.clone())?;
                println!("このリンクでパスワードを決め直してください。30 分有効で、一度だけ使えます。決め直すと、今のログインはすべて切れます。");
                println!();
                println!("{link}");
                Ok(0)
            }
            "admin-web" => {
                if parsed.enable == parsed.disable {
                    return Err(USAGE.to_string());
                }
                command_admin_web(required_data(&parsed)?, parsed.enable)?;
                println!(
                    "{}",
                    if parsed.enable {
                        "管理画面を戻しました。"
                    } else {
                        "管理画面を止めました。今のログインも切りました。"
                    }
                );
                Ok(0)
            }
            "status" => {
                println!("{}", command_status(required_data(&parsed)?)?);
                Ok(0)
            }
            "serve" | "watchdog" => {
                let paths = ServerPaths::new(required_data(&parsed)?)?;
                fs::create_dir_all(paths.state())
                    .map_err(|error| format!("置き場を作れません: {error}"))?;
                if update::is_managed(&paths) {
                    return tokio::task::spawn_blocking(move || watchdog::run(&paths))
                        .await
                        .map_err(|error| format!("見張り役が異常終了しました: {error}"))?;
                }
                crate::logging::install(&paths.state());
                command_run(&paths.root).await
            }
            "run" => {
                let paths = ServerPaths::new(required_data(&parsed)?)?;
                fs::create_dir_all(paths.state())
                    .map_err(|error| format!("置き場を作れません: {error}"))?;
                crate::logging::install(&paths.state());
                command_run(&paths.root).await
            }
            _ => Err(USAGE.to_string()),
        }
    };
    let result: Result<i32, String> = run.await;
    match result {
        Ok(code) => code,
        Err(error) => {
            eprintln!("{error}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::tests::{TestRoot, HANG_LIMIT};

    fn config(text: &str) -> ServerConfig {
        toml::from_str(text).expect("config")
    }

    const VALUED_ARGUMENTS: [(&str, &str, &str); 6] = [
        ("install", "--data", "server-data"),
        ("install", "--url", "https://example.com/"),
        ("install", "--expose", "proxy"),
        ("stage-library", "--shelf", "staged-shelf"),
        ("restore", "--snapshot", "2026-12-20-040000"),
        (
            "activate-library",
            "--generation",
            "01900000-0000-7000-8000-000000000001",
        ),
    ];

    fn argument_error(args: &[&str]) -> Option<String> {
        parse_arguments(&args.iter().map(|arg| (*arg).into()).collect::<Vec<_>>()).err()
    }

    #[test]
    fn valued_arguments_reject_missing_values() {
        let mut failures = Vec::new();
        for (command, flag, _) in VALUED_ARGUMENTS {
            let expected = format!("{flag} に値を指定してください");
            for args in [
                vec![command, flag],
                vec![command, flag, "--no-task"],
                vec![command, flag, ""],
            ] {
                let actual = argument_error(&args);
                if actual.as_deref() != Some(expected.as_str()) {
                    failures.push((args, actual));
                }
            }
        }
        assert!(failures.is_empty(), "値不足の検査に失敗: {failures:#?}");
    }

    #[test]
    fn valued_arguments_reject_repeated_values() {
        let mut failures = Vec::new();
        for (command, flag, value) in VALUED_ARGUMENTS {
            let expected = format!("{flag} は一度だけ指定してください");
            assert!(argument_error(&[command, flag, value]).is_none(), "{flag}");
            let args = [command, flag, value, flag, value];
            let actual = argument_error(&args);
            if actual.as_deref() != Some(expected.as_str()) {
                failures.push((args, actual));
            }
        }
        assert!(failures.is_empty(), "重複の検査に失敗: {failures:#?}");
    }

    fn readiness_fixture(trial: bool, host: &str) -> (TestRoot, ServerPaths, std::net::SocketAddr) {
        let root = TestRoot::created("readiness");
        let paths = ServerPaths::new(&root.0).unwrap();
        fs::create_dir_all(paths.state()).unwrap();
        let reserved = std::net::TcpListener::bind((host, 0)).unwrap();
        let address = reserved.local_addr().unwrap();
        let library = crate::library::Library::create(&paths.shelf()).unwrap();
        fs::write(
            paths.config(),
            format!(
                "listen = \"{address}\"\n[shelf]\nlibrary_id = \"{}\"\nsync_epoch = \"{}\"\n",
                library.id,
                uuid::Uuid::now_v7()
            ),
        )
        .unwrap();
        if trial {
            write_atomic(&paths.current_version(), update::VERSION.as_bytes()).unwrap();
            write_atomic(&paths.pending_version(), update::VERSION.as_bytes()).unwrap();
            UpdateHistory::reconcile(&paths, "0.0.0", chrono::Utc::now());
            UpdateHistory::note_stopping(&paths, update::VERSION, false);
        }
        (root, paths, address)
    }

    #[tokio::test]
    async fn failed_trial_leaves_the_update_outcome_for_rollback() {
        let (_root, paths, _) = readiness_fixture(true, "127.0.0.1");
        write_atomic(&paths.previous_version(), b"0.0.0").unwrap();
        let (checking, checked) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(run_locked(paths.clone(), move |_| {
            checking.send(()).unwrap();
            Err("棚の検査に失敗".into())
        }));
        tokio::time::timeout(HANG_LIMIT, checked)
            .await
            .unwrap()
            .unwrap();
        let history = UpdateHistory::load(&paths);
        assert!(history.entries.is_empty());
        assert_eq!(history.stopping_to.as_deref(), Some(update::VERSION));
        let result = tokio::time::timeout(HANG_LIMIT, server)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, Err("棚の検査に失敗".into()));
        assert!(!paths.ready_mark().exists());
        assert!(paths.pending_version().exists());

        watchdog::roll_back(&paths, update::VERSION, Some("棚の検査に失敗")).unwrap();
        let now = chrono::Utc::now();
        assert!(UpdateHistory::reconcile(&paths, "0.0.0", now));
        assert!(!UpdateHistory::reconcile(&paths, "0.0.0", now));
        let history = UpdateHistory::load(&paths);
        assert_eq!(history.entries.len(), 1);
        let failed = &history.entries[0];
        assert_eq!(failed.result, "failed");
        assert_eq!(failed.to, update::VERSION);
        assert!(failed.reason.as_deref().unwrap().contains("棚の検査に失敗"));
    }

    async fn wait_for_readiness_test(condition: impl Fn() -> bool) {
        tokio::time::timeout(HANG_LIMIT, async {
            while !condition() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn trial_signals_hello_during_check_and_records_success_once_after_confirmation() {
        let (_root, paths, _) = readiness_fixture(true, "127.0.0.1");
        let (checking, checked) = tokio::sync::oneshot::channel();
        let (finish, continue_check) = std::sync::mpsc::channel();
        let server = tokio::spawn(run_locked(paths.clone(), move |_| {
            checking.send(()).unwrap();
            continue_check
                .recv_timeout(HANG_LIMIT)
                .map_err(|error| error.to_string())
        }));
        tokio::time::timeout(HANG_LIMIT, checked)
            .await
            .unwrap()
            .unwrap();
        let mark = watchdog::read_ready_mark(&paths.checking_mark()).unwrap();
        assert_eq!(mark.version, update::VERSION);
        assert_eq!(mark.pid, std::process::id());
        assert!(!paths.ready_mark().exists());
        assert!(UpdateHistory::load(&paths).entries.is_empty());
        finish.send(()).unwrap();
        wait_for_readiness_test(|| paths.ready_mark().exists()).await;
        assert!(UpdateHistory::load(&paths).entries.is_empty());
        // 見張り役が準備完了を受理すると、待機中の印が消える。
        fs::remove_file(paths.pending_version()).unwrap();
        let store = ServerStore::open(&paths.store()).unwrap();
        let audit = || store.list_audit(Some("update"), None, None, 10).unwrap();
        wait_for_readiness_test(|| !audit().is_empty()).await;
        assert_eq!(UpdateHistory::load(&paths).entries[0].result, "applied");
        note_started(&paths, &store);
        assert_eq!(UpdateHistory::load(&paths).entries.len(), 1);
        assert_eq!(audit().len(), 1);
        assert_eq!(audit()[0].action, "更新した");
        server.abort();
        let _ = server.await;
    }

    #[tokio::test]
    async fn standalone_closes_its_listener_when_the_ready_mark_cannot_be_written() {
        // 並んで走るほかの試験は 127.0.0.1 の空いた番号を使う。閉じた直後の番号を取られると、
        // 閉じていないように見えるので、この試験だけのアドレスで待ち受ける。
        let (_root, paths, address) = readiness_fixture(false, "127.0.0.2");
        fs::create_dir(paths.ready_mark()).unwrap();
        let result = tokio::time::timeout(HANG_LIMIT, run_locked(paths, |_| Ok(())))
            .await
            .expect("準備完了を記録できなければ停止する");
        assert!(result.is_err());
        assert!(tokio::net::TcpStream::connect(address).await.is_err());
    }

    #[test]
    fn starting_with_full_update_history_audits_only_new_entries() {
        let root = TestRoot::created("full_update_history");
        let paths = ServerPaths::new(&root.0).unwrap();
        let store = ServerStore::open(&paths.store()).unwrap();
        let old_entry = update::UpdateHistoryEntry {
            at: chrono::Utc::now().to_rfc3339(),
            from: None,
            to: update::VERSION.into(),
            result: "applied".into(),
            downtime_seconds: None,
            reason: None,
        };
        let mut history = UpdateHistory {
            last_version: Some(update::VERSION.into()),
            entries: vec![old_entry; 50],
            ..UpdateHistory::default()
        };
        history.save(&paths);
        let audit = || store.list_audit(Some("update"), None, None, 10).unwrap();

        note_started(&paths, &store);
        assert!(audit().is_empty());

        history.last_version = Some("0.0.0-test".into());
        history.save(&paths);
        note_started(&paths, &store);
        assert_eq!(UpdateHistory::load(&paths).entries.len(), 50);
        let rows = audit();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].action, "更新した");
        assert_eq!(
            rows[0].detail,
            Some(format!("0.0.0-test → {}", update::VERSION))
        );

        note_started(&paths, &store);
        assert_eq!(audit().len(), 1);
    }

    #[tokio::test]
    async fn configured_shelf_mounts_with_explicit_device_grants_and_a_persistent_epoch() {
        use crate::library::protocol::{Id, LibraryIdentity, ReaderBundle};
        use reqwest::{header, StatusCode};

        let temp = TestRoot::new("configured-shelf");
        let paths = ServerPaths::new(&temp.0).unwrap();
        fs::create_dir_all(paths.state()).unwrap();
        let library = crate::library::Library::create(&paths.shelf()).unwrap();
        let id = Id::new(library.id).unwrap();
        let body = "配信で確かめる本文。".repeat(100);
        let saved = library
            .save_readable_work(
                crate::library::WorkSave {
                    request: uuid::Uuid::now_v7(),
                    provider: "pixiv",
                    key: "1",
                    route: "test",
                    data: &serde_json::json!({"detail":{"title":"配信中の作品"},"text":body}),
                    assets: vec![],
                },
                None,
            )
            .unwrap();
        drop(library);
        let epoch = Id::new(uuid::Uuid::now_v7()).unwrap();
        let subject = Id::new(uuid::Uuid::now_v7()).unwrap();
        let parts = assemble(&paths, None, None).unwrap();
        let store = Arc::clone(&parts.context.store);
        let pair = |name| {
            let ticket = store
                .issue_pairing(Role::Reader, Duration::from_secs(60))
                .unwrap();
            store.consume_pairing(&ticket, name).unwrap()
        };
        let granted = pair("登録した端末");
        let other = pair("許可のない端末");
        let text =
            format!(
            "[shelf]\nlibrary_id = \"{}\"\nsync_epoch = \"{}\"\n[shelf.readers]\n\"{}\" = \"{}\"\n",
            id.get(), epoch.get(), granted.device_id, subject.get(),
        );
        let changed_connection = connection_text(&text, &config("")).unwrap();
        let settings = config(&changed_connection).shelf.unwrap();
        assert_eq!(settings.readers.get(&granted.device_id), Some(&subject));
        let mut wrong = settings.clone();
        wrong.library_id = subject;
        assert!(wrong.open(&paths, Arc::clone(&store)).is_err());
        // 開き直しても設定した epoch と許可を使う。
        drop(settings.open(&paths, Arc::clone(&store)).unwrap());
        parts
            .context
            .set_reader_shelf(settings.open(&paths, Arc::clone(&store)).unwrap())
            .unwrap();
        let router = combined_router(Arc::clone(&parts.context));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let serving = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::builder()
            .no_proxy()
            .no_gzip()
            .build()
            .unwrap();
        let get = |token: &str| {
            client
                .get(format!("{base}/api/identity"))
                .bearer_auth(token)
        };
        let denied = get(&other.token).send().await.unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(denied.headers()[header::CACHE_CONTROL], "no-store");
        let identity: LibraryIdentity = get(&granted.token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(identity.library_id, id);
        assert_eq!(identity.subject_id, subject);
        assert_eq!(identity.sync_epoch, epoch);
        let view = format!(
            "{base}/api/libraries/{}/entities/{}/views/snapshot/{}",
            id.get(),
            saved.entity_id,
            saved.snapshot_id,
        );
        let resource = |url: String| {
            client
                .get(url)
                .bearer_auth(&granted.token)
                .header(header::ACCEPT_ENCODING, "gzip")
        };
        let response = resource(format!("{view}/bundle"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-cache, no-transform"
        );
        assert_eq!(response.headers()[header::VARY], "Authorization");
        assert!(!response.headers().contains_key(header::CONTENT_ENCODING));
        let bundle = ReaderBundle::parse(&response.bytes().await.unwrap()).unwrap();
        assert_eq!(bundle.files.len(), 1);
        let file = bundle.files[0].file.to_content_file();
        let response = resource(format!("{view}/resources/body/files/{}/chunks/0", file.id))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, max-age=31536000, immutable, no-transform"
        );
        assert_eq!(response.headers()[header::VARY], "Authorization");
        assert!(!response.headers().contains_key(header::CONTENT_ENCODING));
        assert_eq!(file.chunks.len(), 1);
        let restored =
            piep_storage::decode_chunk(&response.bytes().await.unwrap(), &file.chunks[0]).unwrap();
        assert_eq!(crate::library::Fingerprint::of(&restored), file.id);
        let about = resource(format!("{base}/api/about"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        assert_eq!(about.headers()[header::CACHE_CONTROL], "private, no-store");
        let admin_ticket = store
            .issue_pairing(Role::Admin, Duration::from_secs(60))
            .unwrap();
        let administrator = store.consume_pairing(&admin_ticket, "管理端末").unwrap();
        let status = |token: &str| {
            client
                .get(format!("{base}/api/admin/status"))
                .bearer_auth(token)
        };
        assert_eq!(
            status(&granted.token).send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
        let details: serde_json::Value = status(&administrator.token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        // 係がそろう前に聞かれたら、そろうまで待って答える。
        parts.context.set_starting(true);
        let early = tokio::spawn(status(&administrator.token).send());
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!early.is_finished());
        parts.context.set_starting(false);
        assert_eq!(early.await.unwrap().unwrap().status(), StatusCode::OK);
        let shelf = &details["shelf"];
        assert_eq!(shelf["libraryId"], serde_json::json!(id));
        assert_eq!(shelf["syncEpoch"], serde_json::json!(epoch));
        assert_eq!(shelf["works"], "1");
        // 索引は別のスレッドで作る。応答時点で完了しているかは実行によって変わる。
        assert!(shelf["searchReady"].is_boolean());
        let notices = |token: &str| {
            client
                .get(format!("{base}/api/admin/notices"))
                .bearer_auth(token)
        };
        assert_eq!(
            notices(&granted.token).send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
        // まだ知らせを渡せない間は、口が無いのと同じ。
        assert_eq!(
            notices(&administrator.token).send().await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
        // 携帯の読書位置は管理の口からだけ読める（デスクトップ版が自分の棚へ取り込む）。
        let reading = |token: &str| {
            client
                .get(format!("{base}/api/admin/shelf/reading?cursor=&limit=10"))
                .bearer_auth(token)
        };
        assert_eq!(
            reading(&granted.token).send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
        let positions: serde_json::Value = reading(&administrator.token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(positions["libraryId"], serde_json::json!(id));
        assert_eq!(positions["items"], serde_json::json!([]));
        assert_eq!(positions["cursor"], format!("{}.s.0", epoch.get()));
        assert_eq!(
            get(&administrator.token).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert!(store.revoke_device(&granted.device_id).unwrap());
        assert_eq!(
            get(&granted.token).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        serving.abort();
        let _ = serving.await;
    }

    #[test]
    fn plain_http_is_only_allowed_on_loopback() {
        assert!(config("").validate().is_ok());
        assert!(config(r#"listen = "127.0.0.1:1234""#).validate().is_ok());
        assert!(config(r#"listen = "0.0.0.0:1234""#).validate().is_err());
        assert!(config(r#"listen = "192.168.1.2:1234""#).validate().is_err());
        assert!(config("admin_listen = \"10.0.0.2:1234\"")
            .validate()
            .is_err());
        assert!(config("listen = \"0.0.0.0:1234\"\ntls = \"self-signed\"")
            .validate()
            .is_ok());
        assert!(config("listen = \"0.0.0.0:1234\"\ntls = \"none\"")
            .validate()
            .is_err());
    }

    #[test]
    fn public_url_must_be_https() {
        assert!(config(r#"public_url = "http://example.com/""#)
            .validate()
            .is_err());
        assert!(config(r#"public_url = "https://example.com/piep/""#)
            .validate()
            .is_ok());
    }

    #[test]
    fn public_url_rules_apply_to_saved_and_edited_settings() {
        let overlong = format!("https://example.com/{}/", "x".repeat(512));
        let too_long_with_slash = format!("https://example.com/{}", "x".repeat(492));
        let invalid = [
            "http://example.com/",
            "https://",
            "https:///example.com/",
            "https:example.com/path://name",
            "https://user@example.com/",
            "https://user:pw@example.com/",
            "https://@example.com/",
            "https://example.com/?",
            "https://example.com/#",
            " https://example.com/",
            "https://example.com/a b",
            "https://example.com/a\u{00a0}b",
            "https://example.com/a\nb",
            "https://example.com/a\u{007f}b",
            overlong.as_str(),
            too_long_with_slash.as_str(),
        ];
        let accepted: Vec<_> = invalid
            .into_iter()
            .filter(|url| {
                let saved = ServerConfig {
                    public_url: (*url).into(),
                    ..config("")
                };
                saved.validate().is_ok() || public_url_of(url).is_ok()
            })
            .collect();
        assert!(
            accepted.is_empty(),
            "無効な URL を受け入れました: {accepted:?}"
        );
    }

    #[tokio::test]
    async fn cli_pairing_checks_an_explicit_url_and_normalizes_the_configured_url() {
        let root = crate::server::tests::TestRoot::created("cli-pairing-url");
        let paths = ServerPaths::new(&root.0).unwrap();
        fs::create_dir_all(paths.state()).unwrap();
        fs::write(
            paths.config(),
            "public_url = \"https://example.com/piep\"\n",
        )
        .unwrap();
        let invalid =
            command_admin_pair(&root.0, Some("https://example.com/?q".into()), false).await;
        assert!(invalid.is_err());
        assert_eq!(
            load_config(&paths).unwrap().public_url,
            "https://example.com/piep/"
        );
        let payload = command_admin_pair(&root.0, None, false).await.unwrap();
        let payload: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(payload["url"], "https://example.com/piep/");
    }

    #[test]
    fn the_config_template_is_valid() {
        assert!(toml::from_str::<ServerConfig>(CONFIG_TEMPLATE)
            .expect("template")
            .validate()
            .is_ok());
    }

    #[test]
    fn unknown_settings_are_rejected() {
        assert!(toml::from_str::<ServerConfig>(r#"lisen = "127.0.0.1:1""#).is_err());
    }

    fn change(listen: &str, admin: Option<&str>, public_url: &str, tls: &str) -> ConnectionChange {
        ConnectionChange {
            listen: listen.into(),
            admin_listen: admin.map(Into::into),
            public_url: public_url.into(),
            tls: tls.into(),
            cert: None,
            key: None,
        }
    }

    const LISTENER_PAIRS: [(&str, &str, bool); 8] = [
        ("127.0.0.1:38777", "127.0.0.1:38777", true),
        ("127.0.0.1:38777", "127.0.0.2:38777", false),
        ("0.0.0.0:38777", "127.0.0.1:38777", true),
        ("[::1]:38777", "[::]:38777", true),
        ("[::]:38777", "127.0.0.1:38777", true),
        ("[::1]:38777", "[0:0:0:0:0:0:0:1]:38777", true),
        ("[::1]:38777", "[::2]:38777", false),
        ("0.0.0.0:38777", "[::]:38778", false),
    ];

    #[test]
    fn config_file_checks_listener_address_overlap() {
        let root = TestRoot::created("listener-pair-config");
        let paths = ServerPaths::new(&root.0).unwrap();
        for (listen, admin, conflict) in LISTENER_PAIRS {
            fs::write(
                paths.config(),
                format!(
                    "listen = \"{listen}\"\nadmin_listen = \"{admin}\"\ntls = \"self-signed\"\n"
                ),
            )
            .unwrap();
            let result = load_config(&paths);
            assert_eq!(result.is_err(), conflict, "{listen} / {admin}: {result:?}");
        }
    }

    #[tokio::test]
    async fn admin_connection_checks_listener_address_overlap() {
        let current = config("");
        for (listen, admin, conflict) in LISTENER_PAIRS {
            // 既に待ち受けているアドレスとして渡し、実際の bind は行わない。
            let running = [listen.parse().unwrap(), admin.parse().unwrap()];
            let result = next_connection(
                &current,
                &running,
                change(listen, Some(admin), "", "self-signed"),
            )
            .await;
            assert_eq!(result.is_err(), conflict, "{listen} / {admin}: {result:?}");
        }
    }

    #[tokio::test]
    async fn admin_connection_probes_port_used_on_a_different_host() {
        let occupied = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = occupied.local_addr().unwrap();
        let running = [SocketAddr::from((
            std::net::Ipv6Addr::LOCALHOST,
            address.port(),
        ))];
        let result = next_connection(
            &config(""),
            &running,
            change(&address.to_string(), None, "", "none"),
        )
        .await;
        assert!(result.unwrap_err().contains("では待ち受けられません"));
    }

    #[tokio::test]
    async fn connection_changes_are_checked_before_saving() {
        let current = config("");
        // 自分が使っているポートは確かめられないので、動いている口として渡す。
        let running = [current.listen];
        let next = |change| next_connection(&current, &running, change);
        let open = next(change("0.0.0.0:38777", None, "", "none")).await;
        assert!(open.unwrap_err().contains("HTTPS"));
        let same_port = next(change(
            "127.0.0.1:38777",
            Some("127.0.0.1:38777"),
            "",
            "none",
        ))
        .await;
        assert!(same_port.unwrap_err().contains("別のポート"));
        let plain_url = next(change(
            "127.0.0.1:38777",
            None,
            "http://example.com/",
            "none",
        ))
        .await;
        assert!(plain_url.unwrap_err().contains("https://"));
        let no_files = next(change("127.0.0.1:38777", None, "", "files")).await;
        assert!(no_files.unwrap_err().contains("証明書"));
        let relative = ConnectionChange {
            cert: Some("cert.pem".into()),
            key: Some("key.pem".into()),
            ..change("127.0.0.1:38777", None, "", "files")
        };
        assert!(next(relative).await.unwrap_err().contains("ドライブ"));

        let fine = next(change(
            " 127.0.0.1:38777 ",
            None,
            "https://example.com/piep",
            "none",
        ))
        .await
        .expect("valid change");
        assert_eq!(fine.public_url, "https://example.com/piep/");
        assert!(fine.admin_listen.is_none());
    }

    #[test]
    fn a_public_url_without_an_admin_port_keeps_the_page_on_this_machine() {
        let local = |text: &str| local_admin(&config(text)).map(|address| address.to_string());
        assert_eq!(local(""), None);
        assert_eq!(
            local(r#"public_url = "https://example.com/""#).as_deref(),
            Some("127.0.0.1:38778")
        );
        assert_eq!(
            local(
                "public_url = \"https://example.com/\"
admin_listen = \"127.0.0.1:40000\""
            ),
            None
        );
        // 携帯用の口と重なるなら出さない。
        assert_eq!(
            local(
                "public_url = \"https://example.com/\"
listen = \"127.0.0.1:38778\""
            ),
            None
        );
        assert_eq!(
            default_admin_url(&config(
                "listen = \"0.0.0.0:38777\"
tls = \"self-signed\""
            ))
            .as_deref(),
            Some("https://127.0.0.1:38777/")
        );
        let info = connection_info(&config(r#"public_url = "https://example.com/""#));
        assert_eq!(info.local_admin.as_deref(), Some(LOCAL_ADMIN_ADDRESS));
        assert_eq!(
            LOCAL_ADMIN_ADDRESS.parse::<SocketAddr>().unwrap(),
            SocketAddr::from(([127, 0, 0, 1], LOCAL_ADMIN_PORT))
        );
        assert_eq!(
            default_admin_url(&config(r#"public_url = "https://example.com/""#)).as_deref(),
            Some("http://127.0.0.1:38778/")
        );
    }

    #[test]
    fn saving_a_connection_keeps_comments_and_other_settings() {
        let text = format!(
            "{CONFIG_TEMPLATE}
[update]
auto = false
"
        );
        let next = ServerConfig {
            listen: "0.0.0.0:40001".parse().unwrap(),
            admin_listen: Some("127.0.0.1:40002".parse().unwrap()),
            public_url: "https://example.com/".into(),
            tls: Some(TlsSetting::Files {
                cert: PathBuf::from("C:/certs/cert.pem"),
                key: PathBuf::from("C:/certs/key.pem"),
            }),
            shelf: None,
            update: UpdateConfig::default(),
            backup: None,
            updates: None,
            notify: Vec::new(),
            disk_low_gb: 0,
        };
        let written = connection_text(&text, &next).expect("written");
        assert!(written.contains("# piep-server の設定"));
        // 行の後ろの説明も残る。
        assert!(written.contains("\"0.0.0.0:40001\"   # 読み手（携帯）"));
        assert!(written.contains("# auto = true"));
        let parsed = config(&written);
        assert_eq!(parsed.listen, next.listen);
        assert_eq!(parsed.admin_listen, next.admin_listen);
        assert_eq!(parsed.public_url, next.public_url);
        assert!(matches!(parsed.tls, Some(TlsSetting::Files { .. })));
        assert!(!parsed.update.auto);

        // 分けた口と HTTPS をやめると、項目ごと消える。
        let back = ServerConfig {
            listen: "127.0.0.1:38777".parse().unwrap(),
            admin_listen: None,
            public_url: String::new(),
            tls: None,
            shelf: None,
            update: UpdateConfig::default(),
            backup: None,
            updates: None,
            notify: Vec::new(),
            disk_low_gb: 0,
        };
        let written = connection_text(&written, &back).expect("written again");
        let parsed = config(&written);
        assert!(parsed.admin_listen.is_none());
        assert!(parsed.tls.is_none());
        assert!(parsed.public_url().is_none());
        assert!(!parsed.update.auto);
    }

    #[test]
    fn a_connection_that_cannot_start_is_rolled_back() {
        let root = TestRoot::created("restore-connection-trial");
        let paths = ServerPaths::new(&root.0).unwrap();
        fs::create_dir_all(paths.state()).unwrap();
        fs::write(paths.config(), CONFIG_TEMPLATE).unwrap();
        // 試していなければ何もしない。
        assert!(!restore_trial(&paths).unwrap());

        let next = ServerConfig {
            public_url: "https://example.com/".into(),
            ..config("")
        };
        save_connection(&paths, &next).unwrap();
        assert!(paths.config_trial().exists());
        assert_eq!(
            load_config(&paths).unwrap().public_url,
            "https://example.com/"
        );

        assert!(restore_trial(&paths).unwrap());
        assert!(!paths.config_trial().exists());
        assert_eq!(fs::read_to_string(paths.config()).unwrap(), CONFIG_TEMPLATE);
    }

    #[test]
    fn connection_save_keeps_config_when_trial_mark_cannot_be_written() {
        let root = TestRoot::created("blocked-config-trial");
        let paths = ServerPaths::new(&root.0).unwrap();
        fs::write(paths.config(), CONFIG_TEMPLATE).unwrap();
        fs::create_dir_all(paths.config_trial()).unwrap();
        let next = config("public_url = \"https://example.com/\"");

        assert!(save_connection(&paths, &next).is_err());
        assert_eq!(fs::read_to_string(paths.config()).unwrap(), CONFIG_TEMPLATE);
        assert_eq!(fs::read_dir(paths.state()).unwrap().count(), 1);
    }

    #[test]
    fn restore_keeps_trial_mark_when_previous_config_is_missing() {
        let root = TestRoot::created("missing-previous-config");
        let paths = ServerPaths::new(&root.0).unwrap();
        fs::create_dir_all(paths.state()).unwrap();
        fs::write(paths.config(), CONFIG_TEMPLATE).unwrap();
        fs::write(paths.config_trial(), b"").unwrap();

        assert!(restore_trial(&paths).is_err());
        assert!(paths.config_trial().is_file());
        assert_eq!(fs::read_to_string(paths.config()).unwrap(), CONFIG_TEMPLATE);
    }

    #[test]
    fn concurrent_connection_and_update_saves_keep_both_changes() {
        let root = TestRoot::created("concurrent-config");
        let paths = ServerPaths::new(&root.0).unwrap();
        fs::create_dir_all(paths.state()).unwrap();
        fs::write(paths.config(), CONFIG_TEMPLATE).unwrap();
        let next = config("public_url = \"https://example.com/\"");
        let start = std::sync::Barrier::new(2);

        std::thread::scope(|scope| {
            let connection = scope.spawn(|| {
                start.wait();
                save_connection(&paths, &next)
            });
            let update = scope.spawn(|| {
                start.wait();
                update::write_update_settings(&paths, false, "01:30-02:30")
            });
            connection.join().unwrap().unwrap();
            update.join().unwrap().unwrap();
        });

        let saved = load_config(&paths).unwrap();
        assert_eq!(saved.public_url, "https://example.com/");
        assert!(!saved.update.auto);
        assert_eq!(saved.update.window, "01:30-02:30");
    }
}
