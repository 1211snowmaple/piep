//! 出来事を、`server.toml` の `[[notify]]` にある先へ知らせる。管理画面からも足し引きできる。
//!
//! 送り先の URL には鍵が入りうる。応答・記録・状態・誤りの文にはホスト名だけを残す。
//! 知らせられなくても本来の仕事は止めない。
//!
//! 携帯とデスクトップ版のアプリにも、`Event::app_route` で見せると決めた出来事だけを同じ所から知らせる。

use super::super::app_notices::{AppNotice, Audience, NoticeInbox};
use super::super::durable::write_atomic;
use super::super::save_requests::Work;
use super::super::store::now_ms;
use super::super::update::set_value_kept;
use super::{edit_config, ServerConfig, ServerPaths, CONFIG_FILE};
use crate::analysis::available_space_bytes;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use url::Url;
use uuid::Uuid;

/// 送り直すまでの間。
const RETRY_WAITS: &[Duration] = &[Duration::from_secs(10), Duration::from_secs(60)];
const SEND_LIMIT: Duration = Duration::from_secs(15);
/// 送り先が応えない間に溜めておく数。
const WAITING: usize = 64;
/// 直らない問題を、もう一度知らせるまでの間。失敗のたびに送ると、やり直しのたびに鳴る。
const REMIND_AFTER: Duration = Duration::from_secs(20 * 60 * 60);
/// 画面から足せる送り先の数。
const MAX_TARGETS: usize = 16;
const DISK_CHECK: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Event {
    SyncApplied,
    SyncFailed,
    BackupFinished,
    BackupFailed,
    CheckFinished,
    CheckFailed,
    AuthExpired,
    /// 監視している相手の確認で、作品を保存した。
    WorksSaved,
    /// 携帯から頼まれた保存が済んだ、できなかった。
    SaveFinished,
    SaveFailed,
    DiskLow,
    SelfUpdated,
    SelfUpdateFailed,
    ServerStarted,
    ServerDown,
}

/// アプリでの見せ方。
struct AppRoute {
    to: Group,
    topic: &'static str,
    page: &'static str,
}

enum Group {
    /// 棚を読める携帯と、管理者。
    Readers,
    /// 保存と確認を頼む許可のある携帯と、管理者。
    Savers,
    /// `Detail::devices` に挙げた携帯。
    Asked,
    /// 管理者（デスクトップ版）だけ。
    Admin,
}

/// アプリにだけ見せる詳しさ。外の送り先には渡さない。
#[derive(Debug, Default)]
pub(crate) struct Detail {
    /// 作品の題を含む文。無ければ外へ送る文と同じ。
    pub text: Option<String>,
    /// 押したときに開く作品。
    pub work: Option<Work>,
    pub devices: Vec<String>,
    /// 出来事の時刻。無ければ今。
    pub at: Option<i64>,
}

/// 直るまで続く問題の種類。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Trouble {
    Backup,
    Check,
    Disk,
}

impl Event {
    fn is_problem(self) -> bool {
        matches!(
            self,
            Self::SyncFailed
                | Self::BackupFailed
                | Self::CheckFailed
                | Self::AuthExpired
                | Self::DiskLow
                | Self::SelfUpdateFailed
                | Self::ServerDown
        )
    }

    /// アプリに見せるか、だれに見せるか。出来事を足すたびにここで決める。
    ///
    /// サーバーの世話に関わる出来事は管理者のもので、読むだけの携帯には見せない。無事に済んだことは、
    /// 作品が増えたときのほかは見せない。
    fn app_route(self) -> Option<AppRoute> {
        let (to, topic, page) = match self {
            Self::SaveFinished | Self::SaveFailed => (Group::Asked, "saves", "saves"),
            Self::WorksSaved => (Group::Readers, "works", "library"),
            // 携帯の「自動保存」で見える様子と同じ範囲。
            Self::CheckFailed | Self::AuthExpired => (Group::Savers, "checks", "updates"),
            Self::SyncFailed | Self::BackupFailed | Self::DiskLow | Self::SelfUpdateFailed => {
                (Group::Admin, "server", "server")
            }
            // 止まっているサーバーからは、アプリへ渡せない。
            Self::ServerDown
            | Self::SyncApplied
            | Self::BackupFinished
            | Self::CheckFinished
            | Self::SelfUpdated
            | Self::ServerStarted => return None,
        };
        Some(AppRoute { to, topic, page })
    }

    fn app_notice(self, text: &str, detail: Detail) -> Option<AppNotice> {
        let route = self.app_route()?;
        Some(AppNotice {
            audience: match route.to {
                Group::Readers => Audience::Readers,
                Group::Savers => Audience::Savers,
                Group::Asked => Audience::Devices(detail.devices),
                Group::Admin => Audience::Admin,
            },
            topic: route.topic,
            title: self.title(),
            text: detail.text.unwrap_or_else(|| text.to_owned()),
            page: if detail.work.is_some() {
                "work"
            } else {
                route.page
            },
            work: detail.work,
            at: detail.at.unwrap_or_else(now_ms),
        })
    }

    /// この出来事で始まるか終わる、続く問題。
    fn trouble(self) -> Option<Trouble> {
        match self {
            Self::BackupFinished | Self::BackupFailed => Some(Trouble::Backup),
            Self::CheckFinished | Self::CheckFailed | Self::AuthExpired => Some(Trouble::Check),
            Self::DiskLow => Some(Trouble::Disk),
            _ => None,
        }
    }

    fn title(self) -> &'static str {
        match self {
            Self::SyncApplied => "ライブラリを同期しました",
            Self::SyncFailed => "ライブラリを同期できませんでした",
            Self::BackupFinished => "バックアップが終わりました",
            Self::BackupFailed => "バックアップに失敗しました",
            Self::CheckFinished => "作品の更新の確認が終わりました",
            Self::CheckFailed => "作品の更新の確認が途中で止まりました",
            Self::AuthExpired => "取得元の接続の期限が切れました",
            Self::WorksSaved => "新しい作品を保存しました",
            Self::SaveFinished => "作品を保存しました",
            Self::SaveFailed => "作品を保存できませんでした",
            Self::DiskLow => "空き容量が少なくなりました",
            Self::SelfUpdated => "サーバーを更新しました",
            Self::SelfUpdateFailed => "サーバーの更新に失敗しました",
            Self::ServerStarted => "サーバーが動き始めました",
            Self::ServerDown => "サーバーを起動できません",
        }
    }
}

/// 管理画面に出す送り先。URL は返さない。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotifyTarget {
    id: Uuid,
    kind: &'static str,
    host: String,
    /// 知らせる出来事。無ければ問題だけ。
    events: Option<Vec<Event>>,
    heartbeat_minutes: Option<u64>,
    failed: bool,
}

/// 管理画面からの送り先の追加と変更。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NotifyChange {
    kind: String,
    /// 変えないときは無い。
    url: Option<SecretUrl>,
    events: Option<Vec<Event>>,
    heartbeat_minutes: Option<u64>,
}

impl NotifyChange {
    fn check(&self) -> Result<(), String> {
        if !matches!(self.kind.as_str(), "json" | "ntfy" | "uptime-kuma") {
            return Err("送り先の種類を選んでください".into());
        }
        if let Some(url) = &self.url {
            url.parse()
                .map_err(|_| "URL は http:// か https:// から始めてください")?;
        }
        if self.events.as_ref().is_some_and(Vec::is_empty) {
            return Err("知らせる出来事を一つ以上選んでください".into());
        }
        if self
            .heartbeat_minutes
            .is_some_and(|every| !HEARTBEATS.contains(&every))
        {
            return Err("間隔は 1〜1440 分にしてください".into());
        }
        Ok(())
    }

    fn write(&self, table: &mut toml_edit::Table) {
        set_value_kept(table, "kind", self.kind.as_str().into());
        if let Some(url) = &self.url {
            set_value_kept(table, "url", url.0.trim().into());
        }
        let pushes = self.kind == "uptime-kuma";
        match &self.events {
            Some(events) if !pushes => {
                let names = events.iter().filter_map(|event| {
                    let name = serde_json::to_value(event).ok()?;
                    name.as_str().map(str::to_owned)
                });
                let names = toml_edit::Array::from_iter(names);
                set_value_kept(table, "events", names.into());
            }
            _ => drop(table.remove("events")),
        }
        match self.heartbeat_minutes {
            Some(every) if pushes => {
                set_value_kept(table, "heartbeat_minutes", (every as i64).into());
            }
            _ if pushes => {}
            _ => drop(table.remove("heartbeat_minutes")),
        }
    }
}

/// `[[notify]]` の一つだけを足し・変え・消す。ほかの節と注釈は残す。`old` の送り先が無ければ `None`。
fn notify_text(
    text: &str,
    old: Option<&Target>,
    next: Option<&NotifyChange>,
) -> Result<Option<String>, String> {
    let mut document: toml_edit::DocumentMut = text
        .parse()
        .map_err(|error: toml_edit::TomlError| error.to_string())?;
    let item = document
        .entry("notify")
        .or_insert(toml_edit::Item::ArrayOfTables(Default::default()));
    if !item.is_array_of_tables() {
        // `notify = [{ … }]` の書き方も受け付ける。
        *item = std::mem::take(item)
            .into_array_of_tables()
            .map(toml_edit::Item::ArrayOfTables)
            .unwrap_or_else(|_| toml_edit::Item::ArrayOfTables(Default::default()));
    }
    let tables = item
        .as_array_of_tables_mut()
        .ok_or("通知の設定が不正です")?;
    let place = |tables: &toml_edit::ArrayOfTables, kind: &str, url: &Url| {
        tables.iter().position(|table| {
            let text = |key| table.get(key).and_then(toml_edit::Item::as_str);
            text("kind") == Some(kind)
                && text("url").and_then(|url| Url::parse(url).ok()).as_ref() == Some(url)
        })
    };
    let at = match old {
        Some(old) => match place(tables, old.kind.name(), &old.url) {
            Some(at) => Some(at),
            None => return Ok(None),
        },
        None => None,
    };
    match (at, next) {
        (Some(at), None) => {
            tables.remove(at);
        }
        (_, Some(next)) => {
            if let Some(url) = &next.url {
                let same = place(tables, &next.kind, &url.parse()?);
                if same.is_some() && same != at {
                    return Err("同じ送り先がすでにあります".into());
                }
            }
            if let Some(at) = at {
                if let Some(table) = tables.get_mut(at) {
                    next.write(table);
                }
            } else if next.url.is_none() {
                return Err("URL を入力してください".into());
            } else if tables.len() >= MAX_TARGETS {
                return Err(format!("送り先は {MAX_TARGETS} 件までです"));
            } else {
                let mut table = toml_edit::Table::new();
                next.write(&mut table);
                tables.push(table);
            }
        }
        (None, None) => {}
    }
    Ok(Some(document.to_string()))
}

/// 送り先の URL。`Debug` でも鍵を出さない。
#[derive(Clone, Deserialize)]
#[serde(transparent)]
pub(super) struct SecretUrl(String);

impl std::fmt::Debug for SecretUrl {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("SecretUrl")
    }
}

impl SecretUrl {
    fn parse(&self) -> Result<Url, String> {
        Url::parse(self.0.trim())
            .ok()
            .filter(|url| matches!(url.scheme(), "http" | "https") && url.has_host())
            .ok_or_else(|| {
                "server.toml の notify.url は http:// か https:// から始まる URL にしてください"
                    .into()
            })
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub(super) enum NotifyConfig {
    /// `POST` で JSON を送る。
    Json {
        url: SecretUrl,
        /// 知らせる出来事。無ければ問題だけ。
        events: Option<Vec<Event>>,
    },
    Ntfy {
        url: SecretUrl,
        events: Option<Vec<Event>>,
    },
    /// push の URL へ、動いていることと問題を伝える。
    UptimeKuma {
        url: SecretUrl,
        #[serde(default = "default_heartbeat")]
        heartbeat_minutes: u64,
    },
}

/// 動いていることを伝える間隔の範囲（分）。
const HEARTBEATS: std::ops::RangeInclusive<u64> = 1..=1440;

fn default_heartbeat() -> u64 {
    5
}

pub(super) fn validate(targets: &[NotifyConfig]) -> Result<(), String> {
    for target in targets {
        Target::new(target)?;
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct Message {
    event: Event,
    title: &'static str,
    message: String,
    at: String,
    server: String,
}

impl Message {
    fn new(event: Event, message: String, server: String) -> Self {
        Self {
            event,
            title: event.title(),
            message,
            at: chrono::Local::now().to_rfc3339(),
            server,
        }
    }

    /// 届くかを確かめるための知らせ。
    fn trial(server: String) -> Self {
        Self {
            title: "通知の試し",
            ..Self::new(
                Event::ServerStarted,
                "piep-server からの試しの通知です".into(),
                server,
            )
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Kind {
    Json(Option<Vec<Event>>),
    Ntfy(Option<Vec<Event>>),
    UptimeKuma(Duration),
}

impl Kind {
    fn name(&self) -> &'static str {
        match self {
            Self::Json(_) => "json",
            Self::Ntfy(_) => "ntfy",
            Self::UptimeKuma(_) => "uptime-kuma",
        }
    }
}

struct Target {
    /// 動いている間だけの番号。画面が URL の代わりに使う。
    id: Uuid,
    url: Url,
    host: String,
    kind: Kind,
    /// 最後の知らせを届けられなかった。
    failed: AtomicBool,
}

impl Target {
    fn new(config: &NotifyConfig) -> Result<Self, String> {
        let (url, kind) = match config {
            NotifyConfig::Json { url, events } => (url, Kind::Json(events.clone())),
            NotifyConfig::Ntfy { url, events } => (url, Kind::Ntfy(events.clone())),
            NotifyConfig::UptimeKuma {
                url,
                heartbeat_minutes,
            } => {
                if !HEARTBEATS.contains(heartbeat_minutes) {
                    return Err(
                        "server.toml の notify.heartbeat_minutes は 1〜1440 にしてください".into(),
                    );
                }
                let every = Duration::from_secs(heartbeat_minutes * 60);
                (url, Kind::UptimeKuma(every))
            }
        };
        let url = url.parse()?;
        Ok(Self {
            id: Uuid::now_v7(),
            host: url.host_str().unwrap_or_default().to_owned(),
            url,
            kind,
            failed: AtomicBool::new(false),
        })
    }

    fn wants(&self, event: Event) -> bool {
        match &self.kind {
            Kind::Json(Some(events)) | Kind::Ntfy(Some(events)) => events.contains(&event),
            _ => event.is_problem(),
        }
    }

    fn request(&self, client: &reqwest::Client, message: &Message) -> reqwest::RequestBuilder {
        match &self.kind {
            Kind::Json(_) => client.post(self.url.clone()).json(message),
            Kind::Ntfy(_) => {
                // 見出しに日本語をそのまま置けないので、メールの見出しと同じ形で包む。
                let title = format!("{}: {}", message.server, message.title);
                let title = base64::engine::general_purpose::STANDARD.encode(title);
                let problem = message.event.is_problem();
                client
                    .post(self.url.clone())
                    .header("Title", format!("=?UTF-8?B?{title}?="))
                    .header("Priority", if problem { "high" } else { "default" })
                    .header(
                        "Tags",
                        if problem {
                            "warning"
                        } else {
                            "white_check_mark"
                        },
                    )
                    .body(message.message.clone())
            }
            Kind::UptimeKuma(_) => {
                let status = if message.event.is_problem() {
                    "down"
                } else {
                    "up"
                };
                self.push(client, status, &message.message)
            }
        }
    }

    fn push(&self, client: &reqwest::Client, status: &str, text: &str) -> reqwest::RequestBuilder {
        let mut url = self.url.clone();
        // 画面から写した URL には見本の値が付いている。
        let kept: Vec<(String, String)> = url
            .query_pairs()
            .filter(|(name, _)| !matches!(name.as_ref(), "status" | "msg"))
            .map(|(name, value)| (name.into_owned(), value.into_owned()))
            .collect();
        url.query_pairs_mut()
            .clear()
            .extend_pairs(kept)
            .append_pair("status", status)
            .append_pair("msg", text);
        client.get(url)
    }

    async fn deliver(&self, request: reqwest::RequestBuilder) -> Result<(), String> {
        let sent = async {
            request
                .send()
                .await
                .and_then(reqwest::Response::error_for_status)
        };
        let result = match sent.await {
            // 転送先は設定に無い相手なので、追わない。
            Ok(response) if !response.status().is_success() => {
                Err(format!("HTTP {}", response.status().as_u16()))
            }
            Ok(_) => Ok(()),
            Err(error) => Err(error.without_url().to_string()),
        };
        self.failed.store(result.is_err(), Ordering::Relaxed);
        result
    }

    async fn deliver_message(
        &self,
        client: &reqwest::Client,
        message: &Message,
        waits: &[Duration],
    ) {
        let mut waits = waits.iter();
        while let Err(error) = self.deliver(self.request(client, message)).await {
            let Some(wait) = waits.next() else {
                log::warn!("{} へ通知できません: {error}", self.host);
                return;
            };
            tokio::time::sleep(*wait).await;
        }
    }
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("piep-server")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(SEND_LIMIT)
        .build()
        .map_err(|error| format!("通知の準備ができません: {error}"))
}

/// 続いている問題と、最後に知らせた時刻。
type Troubles = HashMap<Trouble, (String, Instant)>;

/// 管理の口に載せる、送り先ごとの様子。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotifyStatus {
    host: String,
    failed: bool,
}

type Worker = (Arc<Target>, mpsc::Sender<Message>);

pub(crate) struct Notifier {
    targets: RwLock<Vec<Worker>>,
    client: reqwest::Client,
    waits: &'static [Duration],
    troubles: Arc<Mutex<Troubles>>,
    /// アプリへの知らせ。棚を配っているときだけある。
    apps: Option<Arc<NoticeInbox>>,
    server: Box<dyn Fn() -> String + Send + Sync>,
    /// 設定の変更を一つずつにする。
    editing: Mutex<()>,
}

impl Notifier {
    /// 送り先ごとの係を始める。tokio の実行環境の中で呼ぶ。
    pub(super) fn start(
        config: &[NotifyConfig],
        apps: Option<Arc<NoticeInbox>>,
        server: Box<dyn Fn() -> String + Send + Sync>,
    ) -> Result<Arc<Self>, String> {
        Self::start_with(config, apps, server, RETRY_WAITS)
    }

    fn start_with(
        config: &[NotifyConfig],
        apps: Option<Arc<NoticeInbox>>,
        server: Box<dyn Fn() -> String + Send + Sync>,
        waits: &'static [Duration],
    ) -> Result<Arc<Self>, String> {
        let notifier = Self {
            targets: RwLock::new(Vec::new()),
            client: client()?,
            waits,
            troubles: Arc::new(Mutex::new(Troubles::new())),
            apps,
            server,
            editing: Mutex::new(()),
        };
        notifier.replace(config)?;
        Ok(Arc::new(notifier))
    }

    /// 送り先を入れ替える。変わらない送り先の係はそのまま続け、外した係は残りを届けてから終わる。
    fn replace(&self, config: &[NotifyConfig]) -> Result<(), String> {
        let next = config
            .iter()
            .map(Target::new)
            .collect::<Result<Vec<_>, _>>()?;
        let mut targets = self
            .targets
            .write()
            .unwrap_or_else(|error| error.into_inner());
        let mut before = std::mem::take(&mut *targets);
        for target in next {
            let kept = before
                .iter()
                .position(|(old, _)| old.url == target.url && old.kind == target.kind);
            targets.push(match kept {
                Some(at) => before.remove(at),
                None => {
                    let target = Arc::new(target);
                    let (sender, messages) = mpsc::channel(WAITING);
                    tokio::spawn(work(
                        Arc::clone(&target),
                        self.client.clone(),
                        messages,
                        Arc::clone(&self.troubles),
                        self.waits,
                    ));
                    (target, sender)
                }
            });
        }
        Ok(())
    }

    fn workers(&self) -> std::sync::RwLockReadGuard<'_, Vec<Worker>> {
        self.targets
            .read()
            .unwrap_or_else(|error| error.into_inner())
    }

    fn target(&self, id: Uuid) -> Option<Arc<Target>> {
        let workers = self.workers();
        let (target, _) = workers.iter().find(|(target, _)| target.id == id)?;
        Some(Arc::clone(target))
    }

    /// 管理画面に並べる送り先。
    pub(crate) fn list(&self) -> Vec<NotifyTarget> {
        let workers = self.workers();
        workers
            .iter()
            .map(|(target, _)| {
                let (events, every) = match &target.kind {
                    Kind::Json(events) | Kind::Ntfy(events) => (events.clone(), None),
                    Kind::UptimeKuma(every) => (None, Some(every.as_secs() / 60)),
                };
                NotifyTarget {
                    id: target.id,
                    kind: target.kind.name(),
                    host: target.host.clone(),
                    events,
                    heartbeat_minutes: every,
                    failed: target.failed.load(Ordering::Relaxed),
                }
            })
            .collect()
    }

    /// 送り先を足す（`id` が無い）・変える・消す（`next` が無い）。再起動せずに効く。
    ///
    /// 返すのは記録に残すホスト名。その送り先がもう無ければ `None`。
    pub(crate) fn edit(
        &self,
        paths: &ServerPaths,
        id: Option<Uuid>,
        next: Option<&NotifyChange>,
    ) -> Result<Option<String>, String> {
        let _editing = self
            .editing
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(next) = next {
            next.check()?;
        }
        let old = match id {
            Some(id) => match self.target(id) {
                Some(old) => Some(old),
                None => return Ok(None),
            },
            None => None,
        };
        let changed = edit_config(paths, |path| {
            let text = std::fs::read_to_string(path)
                .map_err(|error| format!("{CONFIG_FILE} を読めません: {error}"))?;
            let Some(written) = notify_text(&text, old.as_deref(), next)? else {
                return Ok(None);
            };
            // 読めない中身の一部が返らないよう、詳しい理由は出さない。
            let config: ServerConfig = toml::from_str(&written)
                .map_err(|_| format!("{CONFIG_FILE} を書けません。中身を確かめてください"))?;
            config.validate()?;
            write_atomic(path, written.as_bytes())?;
            Ok(Some(config.notify))
        })?;
        let Some(config) = changed else {
            return Ok(None);
        };
        self.replace(&config)?;
        let added = next
            .and_then(|next| next.url.as_ref()?.parse().ok())
            .and_then(|url| url.host_str().map(str::to_owned));
        Ok(Some(
            added
                .or(old.map(|old| old.host.clone()))
                .unwrap_or_default(),
        ))
    }

    /// 試しの知らせを一度だけ送る。その送り先がもう無ければ `None`。
    pub(crate) async fn test(&self, id: Uuid) -> Option<Result<(), String>> {
        let target = self.target(id)?;
        let message = Message::trial((self.server)());
        Some(target.deliver(target.request(&self.client, &message)).await)
    }

    /// 知らせを送り先ごとの係に渡す。待たない。
    pub(crate) fn tell(&self, event: Event, message: impl Into<String>) {
        self.tell_with(event, message, Detail::default());
    }

    /// アプリにだけ見せる詳しさを添えて知らせる。
    pub(crate) fn tell_with(&self, event: Event, message: impl Into<String>, detail: Detail) {
        let message = message.into();
        if !self.note(event, &message, Instant::now()) {
            return;
        }
        if let Some(apps) = &self.apps {
            let notice = event.app_notice(&message, detail);
            if let Some(Err(error)) = notice.map(|notice| apps.put(&notice)) {
                log::warn!("アプリへの知らせを置けません: {error}");
            }
        }
        let message = Message::new(event, message, (self.server)());
        for (target, sender) in self.workers().iter() {
            if target.wants(event) && sender.try_send(message.clone()).is_err() {
                target.failed.store(true, Ordering::Relaxed);
                log::warn!("{} への通知が溜まっているため、捨てました", target.host);
            }
        }
    }

    /// 続いている問題を覚える。同じ問題をさっき知らせたばかりなら `false`。
    fn note(&self, event: Event, message: &str, now: Instant) -> bool {
        let Some(trouble) = event.trouble() else {
            return true;
        };
        let mut troubles = lock(&self.troubles);
        if !event.is_problem() {
            troubles.remove(&trouble);
            return true;
        }
        if troubles.get(&trouble).is_some_and(|(before, at)| {
            before == message && now.saturating_duration_since(*at) < REMIND_AFTER
        }) {
            return false;
        }
        troubles.insert(trouble, (message.to_owned(), now));
        true
    }

    pub(crate) fn status(&self) -> Vec<NotifyStatus> {
        self.workers()
            .iter()
            .map(|(target, _)| NotifyStatus {
                host: target.host.clone(),
                failed: target.failed.load(Ordering::Relaxed),
            })
            .collect()
    }

    /// 空きが `low_gb` を下回ったら知らせる。境目で行き来しても繰り返さないよう、1 割増えるまで戻さない。
    fn note_space(&self, free: u64, low_gb: u64) {
        let low = low_gb.saturating_mul(1_000_000_000);
        if free < low {
            // 残りの量は毎回変わる。知らせ直しの判断に使う文には入れない。
            self.tell(
                Event::DiskLow,
                format!("サーバーの置き場の空きが {low_gb} GB を下回りました"),
            );
        } else if free >= low.saturating_add(low / 10) {
            lock(&self.troubles).remove(&Trouble::Disk);
        }
    }

    /// 置き場の空きを見張る。`low_gb` が 0 なら見ない。
    pub(super) fn watch_space(self: &Arc<Self>, paths: &ServerPaths, low_gb: u64) {
        if low_gb == 0 {
            return;
        }
        let (notifier, root) = (Arc::clone(self), paths.root.clone());
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(DISK_CHECK);
            loop {
                tick.tick().await;
                if let Some(free) = available_space_bytes(&root) {
                    notifier.note_space(free, low_gb);
                }
            }
        });
    }
}

fn lock(troubles: &Mutex<Troubles>) -> std::sync::MutexGuard<'_, Troubles> {
    troubles.lock().unwrap_or_else(|error| error.into_inner())
}

/// 一つの送り先へ、頼まれた順に届ける。届かない先が、ほかの先を待たせない。
async fn work(
    target: Arc<Target>,
    client: reqwest::Client,
    mut messages: mpsc::Receiver<Message>,
    troubles: Arc<Mutex<Troubles>>,
    waits: &'static [Duration],
) {
    let beat = match target.kind {
        Kind::UptimeKuma(every) => Some(every),
        _ => None,
    };
    let mut tick = tokio::time::interval(beat.unwrap_or(Duration::from_secs(60 * 60)));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            biased;
            message = messages.recv() => match message {
                Some(message) => target.deliver_message(&client, &message, waits).await,
                None => return,
            },
            _ = tick.tick(), if beat.is_some() => {
                let trouble = lock(&troubles).values().next().map(|(text, _)| text.clone());
                let request = match &trouble {
                    Some(text) => target.push(&client, "down", text),
                    None => target.push(&client, "up", "OK"),
                };
                if let Err(error) = target.deliver(request).await {
                    log::warn!("{} へ動いていることを伝えられません: {error}", target.host);
                }
            }
        }
    }
}

/// 本体が立ち上がらないときに、見張り役から一度だけ知らせる。立ち上げ直しを待たせない。
pub(crate) fn tell_from_watchdog(paths: &ServerPaths, event: Event, message: &str) {
    // 設定が壊れて立ち上がらないこともある。そのときは送り先も分からない。
    let Ok(config) = super::load_config(paths) else {
        return;
    };
    if config.notify.is_empty() {
        return;
    }
    let message = Message::new(event, message.into(), server_name(paths));
    let send = move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build();
        let (Ok(runtime), Ok(client)) = (runtime, client()) else {
            log::warn!("通知の準備ができません");
            return;
        };
        runtime.block_on(async {
            for target in config.notify.iter().filter_map(|to| Target::new(to).ok()) {
                if target.wants(event) {
                    target.deliver_message(&client, &message, RETRY_WAITS).await;
                }
            }
        });
    };
    if let Err(error) = std::thread::Builder::new()
        .name("piep-notify".into())
        .spawn(send)
    {
        log::warn!("通知を始められません: {error}");
    }
}

fn server_name(paths: &ServerPaths) -> String {
    super::ServerStore::open(&paths.store())
        .map(|store| store.server_name())
        .unwrap_or_else(|_| "piep-server".into())
}

/// `piep-server test-notify`。すべての送り先へ試しの知らせを一度ずつ送り、結果の文と、全部届いたかを返す。
pub(super) async fn command_test(paths: &ServerPaths) -> Result<(String, bool), String> {
    let config = super::load_config(paths)?;
    if config.notify.is_empty() {
        return Err("server.toml に [[notify]] がありません".into());
    }
    let client = client()?;
    let message = Message::trial(server_name(paths));
    let (mut lines, mut ok) = (Vec::new(), true);
    for config in &config.notify {
        let target = Target::new(config)?;
        lines.push(
            match target.deliver(target.request(&client, &message)).await {
                Ok(()) => format!("{}: 届きました", target.host),
                Err(error) => {
                    ok = false;
                    format!("{}: 届きません（{error}）", target.host)
                }
            },
        );
    }
    Ok((lines.join("\n"), ok))
}

#[cfg(test)]
#[path = "standalone_notify_tests.rs"]
mod tests;
