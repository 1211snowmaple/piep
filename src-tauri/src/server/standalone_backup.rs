//! 配信中の棚から、検証済みの自立した写しを日ごとに作る。設定の画面からも頼める。

use super::super::durable::write_atomic;
use super::super::update::set_value_kept;
use super::super::watchdog::JobGuard;
use super::notify::{Event, Notifier};
use super::{edit_config, ReaderShelfConfig, ServerPaths};
use crate::library::{Library, LibraryId};
use chrono::{DateTime, Datelike, Local, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Timelike};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use uuid::Uuid;

const DIRECTORY: &str = "shelf-backups";
const NAME_FORMAT: &str = "%Y-%m-%d-%H%M%S";
/// 別のプロセスの `piep-server backup` から頼まれたかを見る間隔。
const REQUEST_POLL: Duration = Duration::from_secs(2);
/// `after` を待つ上限。終わらないコマンドで、次の日からの写しまで止めない。
const AFTER_LIMIT: Duration = Duration::from_secs(12 * 60 * 60);

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct BackupConfig {
    enabled: bool,
    time: String,
    keep: usize,
    weekly: usize,
    /// 写しを作った後に動かすプログラムと引数。
    after: Option<Vec<String>>,
}

impl Default for BackupConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            time: "04:00".into(),
            keep: 7,
            weekly: 4,
            after: None,
        }
    }
}

/// 確かめた設定。`enabled` でなければ、時刻は覚えたまま、頼まれたときだけ作る。
#[derive(Debug, Clone)]
pub(super) struct Plan {
    enabled: bool,
    at: NaiveTime,
    keep: Keep,
    after: Option<Vec<String>>,
}

impl Plan {
    pub(super) fn from_config(config: Option<&BackupConfig>) -> Result<Self, String> {
        match config {
            Some(config) => config.plan(),
            // 毎日の設定が無くても、頼まれた写しが際限なく溜まらないようにする。
            None => BackupConfig::default().plan().map(|plan| Self {
                enabled: false,
                ..plan
            }),
        }
    }

    fn settings(&self) -> BackupSettings {
        BackupSettings {
            enabled: self.enabled,
            time: self.at.format("%H:%M").to_string(),
            keep: self.keep.daily,
            weekly: self.keep.weekly,
        }
    }

    /// 毎日始める時刻。切っていれば無い。
    fn daily(&self) -> Option<NaiveTime> {
        self.enabled.then_some(self.at)
    }
}

/// 残す数。日ごとに数えたあと、それより古い分から週ごとに一つ残す。
#[derive(Debug, Clone, Copy)]
pub(super) struct Keep {
    daily: usize,
    weekly: usize,
}

impl BackupConfig {
    pub(super) fn plan(&self) -> Result<Plan, String> {
        if !(1..=30).contains(&self.keep) {
            return Err("server.toml の backup.keep は 1〜30 にしてください".into());
        }
        if self.weekly > 52 {
            return Err("server.toml の backup.weekly は 0〜52 にしてください".into());
        }
        let keep = Keep {
            daily: self.keep,
            weekly: self.weekly,
        };
        if self.after.as_ref().is_some_and(|after| {
            after
                .first()
                .is_none_or(|program| program.trim().is_empty())
        }) {
            return Err(
                "server.toml の backup.after は [\"プログラム\", \"引数\"] の形で書いてください"
                    .into(),
            );
        }
        let at = NaiveTime::parse_from_str(&self.time, "%H:%M")
            .map_err(|_| "server.toml の backup.time は時:分で指定してください")?;
        Ok(Plan {
            enabled: self.enabled,
            at,
            keep,
            after: self.after.clone(),
        })
    }
}

/// 画面から変えられる設定。`after` は任意のプログラムを動かせるので、ここには入れない。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BackupSettings {
    pub enabled: bool,
    /// 毎日始める時刻（`04:00`）。
    pub time: String,
    /// 日ごとに残す数。
    pub keep: usize,
    /// それより古い分から、週ごとに残す数。
    pub weekly: usize,
}

impl BackupSettings {
    /// 今の設定に重ねる。値が範囲の外なら `None`。
    fn onto(&self, plan: &Plan) -> Option<Plan> {
        BackupConfig {
            enabled: self.enabled,
            time: self.time.clone(),
            keep: self.keep,
            weekly: self.weekly,
            after: plan.after.clone(),
        }
        .plan()
        .ok()
    }
}

/// 写しを作った後のコマンド（`after`）の様子。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "state")]
enum AfterResult {
    /// 動かしている途中。サーバーが止まって打ち切ったときも残り、次の起動でやり直す。
    Pending,
    /// 終わった。終了コードが 0 でなければ失敗。
    Exited { code: i32 },
    /// 起動できなかったか、時間内に終わらなかった。
    Failed,
}

/// 最後の試みの控え（`state/backup.json`）。再起動の後も、失敗したままなら見えるようにする。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Attempt {
    /// 写しの名前が表す時刻。
    at: NaiveDateTime,
    library: LibraryId,
    /// 写しと検証にかかった秒数。
    seconds: u64,
    /// 写した台帳の大きさ。作れなかったら無い。
    database_bytes: Option<u64>,
    after: Option<AfterResult>,
    /// 写しを作れなかった理由。パスが入りうるので、口には出さない。
    error: Option<String>,
    /// 頼んだ `piep-server backup` の番号。全部終わったときに書く。
    request: Option<Uuid>,
    /// 利用者が途中で中止したか。写しができた後の中止なら、`database_bytes` がある。
    #[serde(default)]
    stopped: bool,
}

impl Attempt {
    fn load(paths: &ServerPaths) -> Option<Self> {
        let bytes = fs::read(record_path(paths)).ok()?;
        serde_json::from_slice(&bytes)
            .inspect_err(|error| log::warn!("バックアップの控えを読めません: {error}"))
            .ok()
    }

    fn save(&self, paths: &ServerPaths) -> Result<(), String> {
        let bytes = serde_json::to_vec(self).map_err(|error| error.to_string())?;
        write_atomic(&record_path(paths), &bytes)
    }

    /// 写しができる前に中止したか。
    fn stopped_copying(&self) -> bool {
        self.stopped && self.database_bytes.is_none()
    }

    /// 端末に出す文と、全部うまくいったか。
    pub(super) fn describe(&self) -> (String, bool) {
        let at = self.at.format("%Y-%m-%d %H:%M:%S");
        if let Some(error) = &self.error {
            return (format!("{at} のバックアップを作れません: {error}"), false);
        }
        if self.stopped_copying() {
            return (format!("{at} のバックアップを中止しました"), false);
        }
        let made = format!(
            "{at} のバックアップを {} 秒で作りました（台帳 {:.1} MB）",
            self.seconds,
            self.database_bytes.unwrap_or_default() as f64 / 1_000_000.0
        );
        match self.after {
            _ if self.stopped => (format!("{made}。後のコマンドは中止しました"), false),
            None | Some(AfterResult::Exited { code: 0 }) => (made, true),
            Some(AfterResult::Pending) => (format!("{made}。後のコマンドを動かしています"), true),
            Some(AfterResult::Exited { code }) => (
                format!("{made}。後のコマンドは終了コード {code} で失敗しました"),
                false,
            ),
            Some(AfterResult::Failed) => {
                (format!("{made}。後のコマンドを終えられませんでした"), false)
            }
        }
    }
}

/// 知らせる出来事と文。失敗の理由にはパスが入りうるので載せない。
fn report(attempt: &Attempt) -> (Event, String) {
    let problem = match attempt.after {
        _ if attempt.error.is_some() => "写しを作れませんでした",
        Some(AfterResult::Failed) => "バックアップ後のコマンドを終えられませんでした",
        Some(AfterResult::Exited { code }) if code != 0 => {
            let text = format!("バックアップ後のコマンドが終了コード {code} で失敗しました");
            return (Event::BackupFailed, text);
        }
        _ => {
            let text = format!("{} 秒で作りました", attempt.seconds);
            return (Event::BackupFinished, text);
        }
    };
    (
        Event::BackupFailed,
        format!("{problem}。サーバーの記録を確かめてください"),
    )
}

/// 写しひとつの控え（`state/backup-copies.json`）。数えるのに時間がかかるので、作ったときに残す。
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CopyFacts {
    works: Option<u64>,
    /// 前の写しと共有せずに増えたバイト数。
    added_bytes: Option<u64>,
}

fn facts_path(paths: &ServerPaths) -> PathBuf {
    paths.state().join("backup-copies.json")
}

fn load_facts(paths: &ServerPaths) -> BTreeMap<String, CopyFacts> {
    fs::read(facts_path(paths))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_facts(paths: &ServerPaths, facts: &BTreeMap<String, CopyFacts>) {
    let saved = serde_json::to_vec(facts)
        .map_err(|error| error.to_string())
        .and_then(|bytes| write_atomic(&facts_path(paths), &bytes));
    if let Err(error) = saved {
        log::warn!("バックアップの一覧の控えを書けません: {error}");
    }
}

/// 残っている写し。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupCopy {
    /// 消すときと戻すときの名前。
    name: String,
    at: Option<DateTime<Local>>,
    #[serde(flatten)]
    facts: CopyFacts,
}

/// 写しの置き場と、残っている写し（新しい順）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupList {
    folder: PathBuf,
    /// 決めなければ使う置き場か。
    default_folder: bool,
    /// 配っているライブラリと同じドライブか。
    same_drive: bool,
    /// 置き場を開けないか（ドライブが外れているなど）。
    unreachable: bool,
    free_bytes: Option<u64>,
    copies: Vec<BackupCopy>,
}

/// 写しを消そうとした結果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Removal {
    Removed,
    /// 作っている間は、使い回す元を消せない。
    Busy,
    Missing,
}

fn record_path(paths: &ServerPaths) -> PathBuf {
    paths.state().join("backup.json")
}

/// 動いているサーバーへ、別のプロセスから写しを頼むための印。中身は頼んだ番号。
fn request_path(paths: &ServerPaths) -> PathBuf {
    paths.state().join("backup-request")
}

fn requested(paths: &ServerPaths) -> Option<Uuid> {
    fs::read_to_string(request_path(paths)).ok()?.parse().ok()
}

/// `/api/admin/status` に載せるバックアップの様子。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupStatus {
    #[serde(flatten)]
    settings: BackupSettings,
    running: bool,
    /// 中止を頼まれて、止まるのを待っているか。
    stopping: bool,
    /// 最後の試みを中止していれば、それを始めた時刻。
    stopped_at: Option<DateTime<Local>>,
    /// いちばん新しい写しを作り始めた時刻。
    last_at: Option<DateTime<Local>>,
    copies: usize,
    /// 最後の試みが失敗したか。理由はサーバーの記録に残す。
    failed: bool,
    /// 最後の試みにかかった秒数。
    seconds: Option<u64>,
    database_bytes: Option<u64>,
    after: Option<AfterResult>,
}

#[derive(Default)]
struct Progress {
    running: bool,
    /// 動いている分を中止するよう頼まれたか。
    stopping: bool,
    last: Option<NaiveDateTime>,
    copies: usize,
    attempt: Option<Attempt>,
}

/// 配信中の棚のバックアップ。予定と、頼まれた分を同じ係が一つずつ作る。
pub(crate) struct Backups {
    library: Arc<Library>,
    paths: ServerPaths,
    plan: Mutex<Plan>,
    notifier: Arc<Notifier>,
    asked: Notify,
    progress: Mutex<Progress>,
    /// 写しを作る・消す間に持つ。
    copying: Mutex<()>,
}

impl Backups {
    pub(super) fn new(
        library: Arc<Library>,
        paths: ServerPaths,
        plan: Plan,
        notifier: Arc<Notifier>,
    ) -> Self {
        let attempt = Attempt::load(&paths).filter(|attempt| attempt.library == library.id);
        Self {
            library,
            paths,
            plan: Mutex::new(plan),
            notifier,
            asked: Notify::new(),
            progress: Mutex::new(Progress {
                attempt,
                ..Progress::default()
            }),
            copying: Mutex::new(()),
        }
    }

    fn progress(&self) -> std::sync::MutexGuard<'_, Progress> {
        self.progress
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    fn plan(&self) -> Plan {
        self.plan
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    /// 設定を変える。`server.toml` に書き戻し、再起動せずに効かせる。値が範囲の外なら `false`。
    pub(crate) fn set_settings(&self, next: &BackupSettings) -> Result<bool, String> {
        // 保存と反映を同じ順にする。変更が重なっても、ファイルと動いている側に同じ値が残る。
        let mut plan = self.plan.lock().unwrap_or_else(|error| error.into_inner());
        let Some(changed) = next.onto(&plan) else {
            return Ok(false);
        };
        edit_config(&self.paths, |path| {
            let text = fs::read_to_string(path).map_err(|error| error.to_string())?;
            write_atomic(path, settings_text(&text, &changed)?.as_bytes())
        })?;
        *plan = changed;
        Ok(true)
    }

    /// 残っている写し。
    pub(crate) fn list(&self) -> Result<BackupList, String> {
        let id = self.library.id;
        let folder = backup_folder(&self.paths);
        // 置き場が開けなくても場所は返す。返さないと、画面から別の場所へ変えられない。
        let found = shelf_directory(&folder, id).and_then(|parent| managed_copies(id, &parent));
        let unreachable = found
            .as_ref()
            .inspect_err(|error| log::warn!("バックアップの保存先を開けません: {error}"))
            .is_err();
        let known = load_facts(&self.paths);
        let mut counted = false;
        let copies: Vec<BackupCopy> = found
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(at, path)| {
                let name = path.file_name()?.to_str()?.to_owned();
                let mut facts = known.get(&name).copied().unwrap_or_default();
                // 控えを残す前に作った写しは、ここで一度だけ数える。
                if facts.works.is_none() {
                    facts.works = Library::open_backup(&path)
                        .and_then(|copy| copy.item_count())
                        .inspect_err(|error| log::warn!("写しの作品を数えられません: {error}"))
                        .ok();
                    counted |= facts.works.is_some();
                }
                Some(BackupCopy {
                    name,
                    at: Local.from_local_datetime(&at).earliest(),
                    facts,
                })
            })
            .collect();
        // 作っている間は係が控えを書くので、次に開いたときに任せる。
        if counted || (!unreachable && known.len() > copies.len()) {
            if let Ok(_copying) = self.copying.try_lock() {
                let facts = copies
                    .iter()
                    .map(|copy| (copy.name.clone(), copy.facts))
                    .collect();
                save_facts(&self.paths, &facts);
            }
        }
        Ok(BackupList {
            same_drive: drive(&folder) == drive(&self.paths.root),
            free_bytes: crate::analysis::available_space_bytes(&folder),
            unreachable,
            default_folder: chosen_folder(&self.paths).is_none(),
            folder,
            copies,
        })
    }

    /// 写しを一つ消す。ほかの写しと共有している実体は残る。
    pub(crate) fn remove(&self, name: &str) -> Result<Removal, String> {
        let Ok(copying) = self.copying.try_lock() else {
            return Ok(Removal::Busy);
        };
        let id = self.library.id;
        let parent = shelf_directory(&backup_folder(&self.paths), id)?;
        let Some((_, path)) = managed_copies(id, &parent)?
            .into_iter()
            .find(|(_, path)| path.file_name().is_some_and(|found| found == name))
        else {
            return Ok(Removal::Missing);
        };
        // 数十万のファイルを消し終えるまで待たせない。名前を変えた時点で、もう写しとして扱わない。
        let hidden = parent.join(format!("{REMOVING_PREFIX}{}", Uuid::now_v7()));
        fs::rename(&path, &hidden).map_err(|error| error.to_string())?;
        drop(copying);
        std::thread::spawn(move || clear_removed(&parent));
        self.refresh()?;
        Ok(Removal::Removed)
    }

    /// 写しの置き場を変える。前の置き場の写しはそのまま残す。使えない場所なら、その理由を返す。
    pub(crate) fn set_folder(&self, folder: Option<&Path>) -> Result<Option<&'static str>, String> {
        let default = self.paths.root.join(DIRECTORY);
        let folder = folder.filter(|folder| **folder != default);
        if let Some(folder) = folder {
            if !folder.is_absolute() {
                return Ok(Some("D:\\backup の形で、フォルダーの場所を入れてください"));
            }
            const INSIDE: &str = "サーバーの置き場の中や、それを含むフォルダーには保存できません";
            if overlaps(folder, &self.paths.root) {
                return Ok(Some(INSIDE));
            }
            if let Err(error) = usable(folder) {
                log::warn!("バックアップの保存先を使えません: {error}");
                return Ok(Some(
                    "サーバーからそのフォルダーに書き込めません。場所と、サーバーの許可を確かめてください",
                ));
            }
            // 大文字と小文字の違い、`..`、リンクは、実際の場所にしてから比べる。
            if let (Ok(folder), Ok(root)) = (folder.canonicalize(), self.paths.root.canonicalize())
            {
                if overlaps(&folder, &root) {
                    return Ok(Some(INSIDE));
                }
            }
        }
        let chosen = folder.map(Path::to_path_buf);
        let bytes = serde_json::to_vec(&chosen).map_err(|error| error.to_string())?;
        write_atomic(&folder_path(&self.paths), &bytes)?;
        self.refresh()?;
        Ok(None)
    }

    /// 動いている分を中止するよう頼む。動いていなければ何もせず `false`。予定は変えない。
    pub(crate) fn cancel(&self) -> bool {
        let mut progress = self.progress();
        progress.stopping |= progress.running;
        progress.stopping
    }

    fn stopping(&self) -> bool {
        self.progress().stopping
    }

    /// 終えたことにする。終わり際に頼まれた中止を、次の分へ持ち越さない。
    fn finish(&self) {
        let mut progress = self.progress();
        progress.running = false;
        progress.stopping = false;
    }

    /// 中止した写しの作りかけを裏で消す。数十万のファイルになるので待たない。
    fn clear_unfinished(&self) {
        let stopped = self
            .progress()
            .attempt
            .as_ref()
            .is_some_and(Attempt::stopped_copying);
        if !stopped {
            return;
        }
        if let Ok(parent) = shelf_directory(&backup_folder(&self.paths), self.library.id) {
            std::thread::spawn(move || {
                if let Err(error) = Library::clear_unfinished_backups(&parent) {
                    log::warn!("作りかけのバックアップを片付けられません: {error}");
                }
            });
        }
    }

    /// 今すぐ一つ作るよう頼む。作っている最中なら、それで足りるので重ねない。
    pub(crate) fn ask(&self) {
        let mut progress = self.progress();
        if !progress.running {
            progress.running = true;
            self.asked.notify_one();
        }
    }

    pub(crate) fn status(&self) -> BackupStatus {
        let plan = self.plan();
        let progress = self.progress();
        let attempt = progress.attempt.as_ref();
        BackupStatus {
            settings: plan.settings(),
            running: progress.running,
            stopping: progress.stopping,
            stopped_at: attempt
                .filter(|attempt| attempt.stopped)
                .and_then(|attempt| Local.from_local_datetime(&attempt.at).earliest()),
            last_at: progress
                .last
                .and_then(|last| Local.from_local_datetime(&last).earliest()),
            copies: progress.copies,
            failed: attempt.is_some_and(|attempt| attempt.error.is_some()),
            seconds: attempt.map(|attempt| attempt.seconds),
            database_bytes: attempt.and_then(|attempt| attempt.database_bytes),
            after: attempt.and_then(|attempt| attempt.after),
        }
    }

    /// 今ある写しを数え直し、いちばん新しい写しの時刻を返す。
    fn refresh(&self) -> Result<Option<NaiveDateTime>, String> {
        let id = self.library.id;
        let copies = managed_copies(id, &shelf_directory(&backup_folder(&self.paths), id)?)?;
        let last = copies.first().map(|(at, _)| *at);
        let mut progress = self.progress();
        progress.last = last;
        progress.copies = copies.len();
        Ok(last)
    }

    /// 中止した分も、その時刻の予定は済んだものとして扱う。すぐに作り直すと、止めた意味が無い。
    fn settled(&self, last: Option<NaiveDateTime>) -> Option<NaiveDateTime> {
        let progress = self.progress();
        let stopped = progress.attempt.as_ref().filter(|attempt| attempt.stopped);
        last.max(stopped.map(|attempt| attempt.at))
    }

    /// 写しを一つ作って後のコマンドまで済ませ、予定を済ませた時刻を返す。サーバーの停止で打ち切ったら `None`。
    fn work(
        &self,
        at: NaiveDateTime,
        canceled: &(dyn Fn() -> bool + Sync),
    ) -> Option<(bool, Option<NaiveDateTime>)> {
        let _copying = self
            .copying
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let attempt = make(
            &self.paths,
            &self.library,
            &self.plan(),
            at,
            &Halt {
                shutdown: canceled,
                stop: &|| self.stopping(),
            },
            |attempt| {
                // 後のコマンドが長くても、できた写しは先に見えるようにする。
                if let Err(error) = self.refresh() {
                    log::warn!("バックアップの一覧を読めません: {error}");
                }
                self.progress().attempt = Some(attempt.clone());
            },
        )?;
        let failed = attempt.error.is_some();
        self.tell(&attempt);
        self.progress().attempt = Some(attempt);
        self.clear_unfinished();
        let last = self
            .refresh()
            .inspect_err(|error| log::error!("バックアップの一覧を読めません: {error}"))
            .ok()
            .flatten();
        Some((failed, self.settled(last)))
    }

    fn tell(&self, attempt: &Attempt) {
        // 自分で止めたことは知らせない。
        if attempt.stopped {
            return;
        }
        let (event, text) = report(attempt);
        self.notifier.tell(event, text);
    }

    /// 前の起動で終わらなかった後のコマンドを、その写しが残っていればやり直す。
    fn resume_after(&self, canceled: &(dyn Fn() -> bool + Sync)) {
        let Some(mut attempt) = self.progress().attempt.clone() else {
            return;
        };
        if attempt.after != Some(AfterResult::Pending) {
            return;
        }
        let _copying = self
            .copying
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let snapshot = shelf_directory(&backup_folder(&self.paths), attempt.library)
            .map(|parent| parent.join(attempt.at.format(NAME_FORMAT).to_string()))
            .ok()
            .filter(|path| Library::backup_identity(path).is_ok_and(|id| id == attempt.library));
        attempt.after = match (self.plan().after, snapshot) {
            (Some(command), Some(snapshot)) => {
                self.progress().running = true;
                let halt = Halt {
                    shutdown: canceled,
                    stop: &|| self.stopping(),
                };
                let canceled = || halt.canceled();
                match run_after(&command, &snapshot, attempt.library, AFTER_LIMIT, &canceled) {
                    Some(result) => Some(result),
                    None if (halt.stop)() => {
                        attempt.stopped = true;
                        None
                    }
                    None => return,
                }
            }
            _ => None,
        };
        log_attempt(&attempt);
        self.tell(&attempt);
        if let Err(error) = attempt.save(&self.paths) {
            log::error!("バックアップの結果を控えられません: {error}");
        }
        self.progress().attempt = Some(attempt);
        self.finish();
    }
}

/// `[backup]` の節だけを書き換える。注釈と `after` は残す。
fn settings_text(text: &str, plan: &Plan) -> Result<String, String> {
    let mut document: toml_edit::DocumentMut = text
        .parse()
        .map_err(|error: toml_edit::TomlError| error.to_string())?;
    let table = document
        .entry("backup")
        .or_insert(toml_edit::Item::Table(toml_edit::Table::new()))
        .as_table_like_mut()
        .ok_or("バックアップの設定が不正です")?;
    let settings = plan.settings();
    // 入れているときは書かない。この項目を知らない前の版へ戻しても、設定を読める。
    if settings.enabled {
        table.remove("enabled");
    } else {
        set_value_kept(table, "enabled", false.into());
    }
    set_value_kept(table, "time", settings.time.into());
    set_value_kept(table, "keep", (settings.keep as i64).into());
    set_value_kept(table, "weekly", (settings.weekly as i64).into());
    Ok(document.to_string())
}

fn log_attempt(attempt: &Attempt) {
    match attempt.describe() {
        (text, _) if attempt.stopped => log::info!("配信中のライブラリ: {text}"),
        (text, true) => log::info!("配信中のライブラリ: {text}"),
        (text, false) => log::error!("配信中のライブラリ: {text}"),
    }
}

/// 途中で止める二つのわけ。サーバーの停止は次の起動でやり直し、利用者の中止はそこで終える。
struct Halt<'a> {
    shutdown: &'a (dyn Fn() -> bool + Sync),
    stop: &'a (dyn Fn() -> bool + Sync),
}

impl Halt<'_> {
    fn canceled(&self) -> bool {
        (self.shutdown)() || (self.stop)()
    }
}

/// 写しを作り、後のコマンドを動かし、結果を控える。サーバーの停止で打ち切ったら `None` で、頼まれた印は残す。
fn make(
    paths: &ServerPaths,
    library: &Library,
    plan: &Plan,
    at: NaiveDateTime,
    halt: &Halt<'_>,
    copied: impl FnOnce(&Attempt),
) -> Option<Attempt> {
    let request = requested(paths);
    let started = Instant::now();
    let folder = backup_folder(paths);
    let canceled = || halt.canceled();
    let result = back_up(library, &folder, at, Some(plan.keep), &canceled);
    let stopped = result.is_err() && (halt.stop)();
    if result.is_err() && !stopped && canceled() {
        return None;
    }
    let mut attempt = Attempt {
        at,
        library: library.id,
        seconds: started.elapsed().as_secs(),
        database_bytes: None,
        after: None,
        error: None,
        request: None,
        stopped,
    };
    match result {
        Ok(Copied { snapshot, added }) => {
            let mut facts = load_facts(paths);
            facts.insert(
                at.format(NAME_FORMAT).to_string(),
                CopyFacts {
                    works: Library::open_backup(&snapshot)
                        .and_then(|copy| copy.item_count())
                        .ok(),
                    added_bytes: Some(added),
                },
            );
            save_facts(paths, &facts);
            attempt.database_bytes = fs::metadata(snapshot.join("library.db"))
                .ok()
                .map(|file| file.len());
            if let Some(command) = &plan.after {
                attempt.after = Some(AfterResult::Pending);
                if let Err(error) = attempt.save(paths) {
                    log::error!("バックアップの結果を控えられません: {error}");
                }
                copied(&attempt);
                attempt.after = run_after(command, &snapshot, library.id, AFTER_LIMIT, &canceled);
                if attempt.after.is_none() {
                    if !(halt.stop)() {
                        return None;
                    }
                    attempt.stopped = true;
                }
            }
        }
        Err(_) if stopped => {}
        Err(error) => attempt.error = Some(error),
    }
    attempt.request = request;
    log_attempt(&attempt);
    match attempt.save(paths) {
        // 控えられなかったら印を残し、頼んだ側を待たせたまま次に任せる。
        Ok(()) if request.is_some() => {
            if let Err(error) = fs::remove_file(request_path(paths)) {
                log::warn!("バックアップを頼む印を消せません: {error}");
            }
        }
        Ok(()) => {}
        Err(error) => log::error!("バックアップの結果を控えられません: {error}"),
    }
    Some(attempt)
}

/// 写しを作った後のコマンドを終わるまで待つ。打ち切ったら `None`。
///
/// 出力には送り先の鍵などが入りうるので、捨てて終了コードだけを残す。
fn run_after(
    command: &[String],
    snapshot: &Path,
    library: LibraryId,
    limit: Duration,
    canceled: &(dyn Fn() -> bool + Sync),
) -> Option<AfterResult> {
    let snapshot = snapshot.to_string_lossy();
    let mut words = command.iter().map(|word| {
        word.replace("{snapshot}", &snapshot)
            .replace("{library}", &library.to_string())
    });
    let mut process = Command::new(words.next().unwrap_or_default());
    process
        .args(words)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        process.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    // 手放すと、コマンドが起動した子まで終わる。
    let job = JobGuard::new();
    let mut child = match process.spawn() {
        Ok(child) => child,
        Err(error) => {
            log::error!("バックアップの後のコマンドを起動できません: {error}");
            return Some(AfterResult::Failed);
        }
    };
    job.adopt(&child);
    let started = Instant::now();
    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return Some(AfterResult::Exited {
                    code: status.code().unwrap_or(-1),
                })
            }
            Ok(None) if canceled() => break None,
            Ok(None) if started.elapsed() >= limit => {
                log::error!("バックアップの後のコマンドが時間内に終わりませんでした");
                break Some(AfterResult::Failed);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(error) => {
                log::error!("バックアップの後のコマンドを待てません: {error}");
                break Some(AfterResult::Failed);
            }
        }
    };
    let _ = child.kill();
    drop(job);
    let _ = child.wait();
    result
}

/// `piep-server backup`。サーバーが動いていれば頼んで待ち、止まっていればここで作る。
pub(super) fn command(
    paths: &ServerPaths,
    shelf: &ReaderShelfConfig,
    plan: &Plan,
) -> Result<Attempt, String> {
    if let Some(_lock) = super::try_lock_server(paths)? {
        let library = Library::open_matching(&shelf.root(paths)?, shelf.library_id.get())
            .map_err(|error| format!("ライブラリを開けません: {error}"))?;
        return make(
            paths,
            &library,
            plan,
            Local::now().naive_local(),
            &Halt {
                shutdown: &|| false,
                stop: &|| false,
            },
            |_| {},
        )
        .ok_or_else(|| "バックアップを打ち切りました".into());
    }
    let request = match requested(paths) {
        // 先に頼んだ人がいれば、同じ写しを待つ。
        Some(request) => request,
        None => {
            let request = Uuid::now_v7();
            write_atomic(&request_path(paths), request.to_string().as_bytes())?;
            request
        }
    };
    eprintln!("動いているサーバーに頼みました。終わるまで待ちます。");
    loop {
        if let Some(attempt) =
            Attempt::load(paths).filter(|attempt| attempt.request == Some(request))
        {
            return Ok(attempt);
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// 最後の試みの結果の文。
pub(super) fn last_result(paths: &ServerPaths) -> Option<String> {
    Attempt::load(paths).map(|attempt| attempt.describe().0)
}

/// 画面で選んだ写しの置き場の控え。`server.toml` は知らないキーを断るので、足すと前のバージョンへ戻せなくなる。
fn folder_path(paths: &ServerPaths) -> PathBuf {
    paths.state().join("backup-folder.json")
}

/// 画面で選んだ写しの置き場。選んでいなければ無い。
fn chosen_folder(paths: &ServerPaths) -> Option<PathBuf> {
    let bytes = fs::read(folder_path(paths)).ok()?;
    serde_json::from_slice::<Option<PathBuf>>(&bytes)
        .inspect_err(|error| log::warn!("バックアップの保存先の控えを読めません: {error}"))
        .ok()
        .flatten()
}

/// 写しの置き場。
fn backup_folder(paths: &ServerPaths) -> PathBuf {
    chosen_folder(paths).unwrap_or_else(|| paths.root.join(DIRECTORY))
}

/// 残っている写しの名前（新しい順）。
pub(super) fn names(paths: &ServerPaths, library: LibraryId) -> Result<Vec<String>, String> {
    let parent = shelf_directory(&backup_folder(paths), library)?;
    Ok(managed_copies(library, &parent)?
        .into_iter()
        .filter_map(|(_, path)| Some(path.file_name()?.to_str()?.to_owned()))
        .collect())
}

/// 写しの名前なら置き場の中を、そうでなければ外から運んだ写しの場所を指す。
pub(super) fn locate(paths: &ServerPaths, library: Option<LibraryId>, snapshot: &Path) -> PathBuf {
    match library {
        Some(library) if copied_at(snapshot.as_os_str()).is_some() => backup_folder(paths)
            .join(library.to_string())
            .join(snapshot),
        _ => snapshot.to_path_buf(),
    }
}

/// 戻す直前の棚を控える。戻す元の写しを消さないよう、古い写しは整理しない。
pub(super) fn before_restore(
    paths: &ServerPaths,
    shelf: &ReaderShelfConfig,
) -> Result<PathBuf, String> {
    let library = Library::open_matching(&shelf.root(paths)?, shelf.library_id.get())
        .map_err(|error| error.to_string())?;
    back_up(
        &library,
        &backup_folder(paths),
        Local::now().naive_local(),
        None,
        &|| false,
    )
    .map(|copied| copied.snapshot)
}

fn safe_directory(path: &Path) -> Result<(), String> {
    match fs::create_dir(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            piep_storage::regular_directory(path).map_err(|error| error.to_string())
        }
        Err(error) => Err(error.to_string()),
    }
}

/// 消している途中の写しの頭。落ちても、次に見たときに続きを消す。
const REMOVING_PREFIX: &str = ".piep-removing-";

fn clear_removed(parent: &Path) {
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let removing = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(REMOVING_PREFIX));
        if removing && piep_storage::regular_directory(&entry.path()).is_ok() {
            if let Err(error) = fs::remove_dir_all(entry.path()) {
                log::warn!("消したバックアップの片付けを終えられません: {error}");
            }
        }
    }
}

/// フォルダーを用意し、書き込めるかを確かめる。
fn usable(folder: &Path) -> Result<(), String> {
    fs::create_dir_all(folder).map_err(|error| error.to_string())?;
    piep_storage::regular_directory(folder).map_err(|error| error.to_string())?;
    let probe = folder.join(format!(".piep-check-{}", Uuid::now_v7()));
    fs::write(&probe, b"piep").map_err(|error| error.to_string())?;
    fs::remove_file(&probe).map_err(|error| error.to_string())
}

/// どちらかがもう一方の中にあるか。
fn overlaps(one: &Path, other: &Path) -> bool {
    one.starts_with(other) || other.starts_with(one)
}

/// 同じドライブかを見分ける、場所の頭。
fn drive(path: &Path) -> Option<std::ffi::OsString> {
    match path.components().next()? {
        std::path::Component::Prefix(prefix) => Some(prefix.as_os_str().to_ascii_uppercase()),
        _ => None,
    }
}

/// この棚の写しを置く場所。
fn shelf_directory(backups: &Path, library: LibraryId) -> Result<PathBuf, String> {
    safe_directory(backups)?;
    let parent = backups.join(library.to_string());
    safe_directory(&parent)?;
    Ok(parent)
}

/// 写しの名前が表す時刻。日付だけの名前は、時刻を付ける前に作った写し。
fn copied_at(name: &std::ffi::OsStr) -> Option<NaiveDateTime> {
    let name = name.to_str()?;
    if let Ok(at) = NaiveDateTime::parse_from_str(name, NAME_FORMAT) {
        return (at.format(NAME_FORMAT).to_string() == name).then_some(at);
    }
    let date = NaiveDate::parse_from_str(name, "%Y-%m-%d").ok()?;
    (date.to_string() == name).then(|| date.and_time(NaiveTime::MIN))
}

/// 作った写しと、前の写しから増えたバイト数。
#[derive(Debug)]
struct Copied {
    snapshot: PathBuf,
    added: u64,
}

/// 写しを一つ作ってその場所を返す。`keep` があれば完成した写しだけを整理する。作れなかったら何も消さない。
///
/// 一番新しい写しと変わらない実体は共有するので、増えるのは変わった分だけになる。
fn back_up(
    library: &Library,
    folder: &Path,
    at: NaiveDateTime,
    keep: Option<Keep>,
    canceled: &(dyn Fn() -> bool + Sync),
) -> Result<Copied, String> {
    let parent = shelf_directory(folder, library.id)?;
    let destination = parent.join(at.format(NAME_FORMAT).to_string());
    let mut copies = managed_copies(library.id, &parent)?;
    // 時計が戻っていたら、先の時刻の写しを整理の数に入れない。
    copies.retain(|(copied, _)| *copied < at);
    // 前の写しを開けなければ、共有せずに全部を写す。
    let base = copies.first().and_then(|(_, path)| {
        Library::open_backup(path)
            .inspect_err(|error| log::warn!("前の写しを開けないため、全部を写します: {error}"))
            .ok()
    });
    let added = library
        .backup_sharing(&destination, base.as_deref(), canceled)
        .map_err(|error| error.to_string())?;
    drop(base);
    if let Some(keep) = keep {
        copies.insert(0, (at, destination.clone()));
        for path in surplus(copies, keep) {
            // 新しい写しはできているので、片付けの失敗は次の回に任せる。
            if let Err(error) = fs::remove_dir_all(&path) {
                log::warn!(
                    "古いバックアップを消せません（{}）: {error}",
                    path.display()
                );
            }
        }
    }
    Ok(Copied {
        snapshot: destination,
        added,
    })
}

/// 残す数を超えた写し。渡す並びは新しい順。
///
/// 一日に何度か作っていれば、その日の最後の写しだけを数える。日ごとの分より古い写しは、
/// 週ごとに最後の一つを残す。
fn surplus(copies: Vec<(NaiveDateTime, PathBuf)>, keep: Keep) -> Vec<PathBuf> {
    let mut days = HashSet::new();
    let mut weeks = HashSet::new();
    copies
        .into_iter()
        .filter(|(at, _)| {
            if !days.insert(at.date()) {
                return true;
            }
            if days.len() <= keep.daily {
                return false;
            }
            let week = at.date().iso_week();
            weeks.len() >= keep.weekly || !weeks.insert((week.year(), week.week()))
        })
        .map(|(_, path)| path)
        .collect()
}

/// この棚の写し（新しい順）。別名のファイルや、同じ名前でもこの棚の写しと
/// 確かめられない物は含めない。
fn managed_copies(
    library: LibraryId,
    parent: &Path,
) -> Result<Vec<(NaiveDateTime, PathBuf)>, String> {
    let mut copies = Vec::new();
    for entry in fs::read_dir(parent).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let Some(at) = copied_at(&entry.file_name()) else {
            continue;
        };
        if piep_storage::regular_directory(&path).is_ok()
            && Library::backup_identity(&path).is_ok_and(|id| id == library)
        {
            copies.push((at, path));
        }
    }
    copies.sort_unstable_by_key(|(at, _)| std::cmp::Reverse(*at));
    Ok(copies)
}

/// 今日の分を作る時刻になり、まだ作っていないか。
fn due(now: NaiveDateTime, at: Option<NaiveTime>, last: Option<NaiveDateTime>) -> bool {
    at.is_some_and(|at| {
        now.time() >= at
            // 日付だけの名前の写しは、その日の予定で作ったもの。
            && !last.is_some_and(|last| {
                last.date() == now.date() && (last.time() >= at || last.time() == NaiveTime::MIN)
            })
    })
}

pub(super) async fn run(backups: Arc<Backups>, mut stop: tokio::sync::oneshot::Receiver<()>) {
    let mut tick = tokio::time::interval(REQUEST_POLL);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut retry_at = None;
    // サーバーの停止や棚の切り替えを、写し終わるまで待たせない。次の起動でやり直す。
    let canceled = Arc::new(AtomicBool::new(false));
    let (task, cancel) = (Arc::clone(&backups), Arc::clone(&canceled));
    let mut starting = tokio::task::spawn_blocking(move || {
        let last = task.refresh();
        if let Ok(parent) = shelf_directory(&backup_folder(&task.paths), task.library.id) {
            clear_removed(&parent);
        }
        task.clear_unfinished();
        task.resume_after(&|| cancel.load(Ordering::Relaxed));
        last.map(|last| task.settled(last))
    });
    let started = tokio::select! {
        started = &mut starting => started,
        _ = &mut stop => {
            canceled.store(true, Ordering::Relaxed);
            let _ = starting.await;
            return;
        }
    };
    let mut last = match started {
        Ok(Ok(last)) => last,
        Ok(Err(error)) => {
            log::error!("バックアップの一覧を読めません: {error}");
            None
        }
        Err(error) => {
            log::error!("バックアップの処理を始められません: {error}");
            return;
        }
    };
    loop {
        let asked = tokio::select! {
            biased;
            _ = &mut stop => break,
            _ = backups.asked.notified() => true,
            _ = tick.tick() => requested(&backups.paths).is_some(),
        };
        // 写しの名前と同じ秒までにして、どの写しの試みかを照らせるようにする。
        let now = Local::now().naive_local();
        let now = now.with_nanosecond(0).unwrap_or(now);
        let waiting = retry_at.is_some_and(|retry| tokio::time::Instant::now() < retry);
        if !asked && (waiting || !due(now, backups.plan().daily(), last)) {
            continue;
        }
        backups.progress().running = true;
        let (task, cancel) = (Arc::clone(&backups), Arc::clone(&canceled));
        let mut copying =
            tokio::task::spawn_blocking(move || task.work(now, &|| cancel.load(Ordering::Relaxed)));
        let copied = tokio::select! {
            copied = &mut copying => copied,
            _ = &mut stop => {
                canceled.store(true, Ordering::Relaxed);
                let _ = copying.await;
                break;
            }
        };
        let failed = match copied {
            Ok(Some((failed, newest))) => {
                last = newest.or(last);
                failed
            }
            Ok(None) => break,
            Err(error) => {
                log::error!("バックアップの処理が異常終了しました: {error}");
                true
            }
        };
        retry_at = failed.then(|| tokio::time::Instant::now() + Duration::from_secs(15 * 60));
        backups.finish();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WEEK: Keep = Keep {
        daily: 7,
        weekly: 0,
    };

    fn at(day: u32, hour: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 12, day)
            .unwrap()
            .and_hms_opt(hour, 0, 0)
            .unwrap()
    }

    fn directory(root: &Path, library: &Library) -> PathBuf {
        root.join("shelf-backups").join(library.id.to_string())
    }

    fn silent() -> Arc<Notifier> {
        Notifier::start(&[], None, Box::new(String::new)).unwrap()
    }

    fn paths(root: &Path) -> ServerPaths {
        let paths = ServerPaths::new(root).unwrap();
        fs::create_dir_all(paths.state()).unwrap();
        paths
    }

    fn plan(at: Option<NaiveTime>, after: Option<&[&str]>) -> Plan {
        Plan {
            enabled: at.is_some(),
            at: at.unwrap_or_default(),
            keep: WEEK,
            after: after.map(|words| words.iter().map(|word| (*word).into()).collect()),
        }
    }

    async fn copies(backups: &Backups, count: usize) {
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let status = backups.status();
                if status.copies == count && !status.running {
                    assert!(!status.failed);
                    assert!(status.last_at.is_some());
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
    }

    #[test]
    fn copies_can_be_listed_removed_and_moved_to_another_folder() {
        let root = tempfile::tempdir().unwrap();
        let library = Arc::new(Library::create(&root.path().join("source")).unwrap());
        let server = root.path().join("server");
        let paths = paths(&server);
        let backups = Backups::new(Arc::clone(&library), paths, plan(None, None), silent());
        for day in [20, 21] {
            backups.work(at(day, 4), &|| false).unwrap();
        }
        let names = |backups: &Backups| {
            let list = backups.list().unwrap();
            let names: Vec<_> = list.copies.iter().map(|copy| copy.name.clone()).collect();
            (list, names)
        };
        let (list, found) = names(&backups);
        assert_eq!(found, ["2026-12-21-040000", "2026-12-20-040000"]);
        assert!(list.default_folder && list.same_drive);
        assert_eq!(list.copies[0].facts.works, Some(0));
        assert!(list.copies[0].facts.added_bytes > Some(0));

        // 控えを残す前に作った写しも、作品だけは数え直せる。
        fs::remove_file(facts_path(&backups.paths)).unwrap();
        let (list, _) = names(&backups);
        assert_eq!(list.copies[1].facts.works, Some(0));
        assert_eq!(list.copies[1].facts.added_bytes, None);

        let removed = |name: &str| backups.remove(name).unwrap();
        assert_eq!(removed("../../source"), Removal::Missing);
        assert_eq!(removed("2026-12-19-040000"), Removal::Missing);
        let copying = backups.copying.lock().unwrap();
        assert_eq!(removed("2026-12-20-040000"), Removal::Busy);
        drop(copying);
        assert_eq!(removed("2026-12-20-040000"), Removal::Removed);
        assert_eq!(names(&backups).1, ["2026-12-21-040000"]);
        assert_eq!(backups.status().copies, 1);

        // 置き場を含む場所と、相対の場所は断る。
        for refused in [Path::new("backup"), root.path(), &server.join("inside")] {
            assert!(backups.set_folder(Some(refused)).unwrap().is_some());
        }
        // 書き方が違っても、同じ場所なら断る。
        let detour = root.path().join("other").join("..").join("server");
        fs::create_dir_all(root.path().join("other")).unwrap();
        assert!(backups.set_folder(Some(&detour)).unwrap().is_some());
        let other = root.path().join("other");
        assert_eq!(backups.set_folder(Some(&other)).unwrap(), None);
        assert!(names(&backups).1.is_empty());
        backups.work(at(22, 4), &|| false).unwrap();
        let (list, found) = names(&backups);
        assert_eq!(found, ["2026-12-22-040000"]);
        assert_eq!((list.folder, list.default_folder), (other.clone(), false));
        // 置き場が開けなくなっても、一覧は場所を返し、控えを消さない。
        let away = root.path().join("away");
        fs::rename(&other, &away).unwrap();
        fs::write(&other, b"").unwrap();
        let (list, found) = names(&backups);
        assert!(list.unreachable && found.is_empty());
        assert_eq!(load_facts(&backups.paths).len(), 1);
        fs::remove_file(&other).unwrap();
        fs::rename(&away, &other).unwrap();
        // 前の置き場の写しは残り、戻せばまた見える。
        assert_eq!(backups.set_folder(None).unwrap(), None);
        assert_eq!(names(&backups).1, ["2026-12-21-040000"]);
    }

    #[tokio::test]
    async fn a_late_start_makes_todays_copy_and_another_is_made_only_when_asked() {
        let root = tempfile::tempdir().unwrap();
        let library = Arc::new(Library::create(&root.path().join("shelf")).unwrap());
        let backups = Arc::new(Backups::new(
            Arc::clone(&library),
            paths(root.path()),
            plan(Some(NaiveTime::MIN), None),
            silent(),
        ));
        let settings = backups.status().settings;
        assert_eq!((settings.enabled, settings.time.as_str()), (true, "00:00"));
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(run(Arc::clone(&backups), stopped));
        copies(&backups, 1).await;
        // 写しの名前は秒まで。同じ秒に二つ目を頼まない。
        tokio::time::sleep(Duration::from_millis(1_100)).await;
        backups.ask();
        assert!(backups.status().running);
        // 一日に残すのは最後の一つなので、数は変わらず新しい方へ入れ替わる。
        let first = backups.status().last_at;
        tokio::time::timeout(Duration::from_secs(15), async {
            while backups.status().last_at == first {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        copies(&backups, 1).await;
        stop.send(()).unwrap();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn without_a_schedule_a_copy_is_made_when_asked() {
        let root = tempfile::tempdir().unwrap();
        let library = Arc::new(Library::create(&root.path().join("shelf")).unwrap());
        let backups = Arc::new(Backups::new(
            Arc::clone(&library),
            paths(root.path()),
            plan(None, None),
            silent(),
        ));
        backups.ask();
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(run(Arc::clone(&backups), stopped));
        copies(&backups, 1).await;
        assert!(!backups.status().settings.enabled);
        stop.send(()).unwrap();
        task.await.unwrap();
    }

    #[test]
    fn a_stopped_copy_is_cleared_and_not_made_again_that_day() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        let library = Arc::new(Library::create(&root.path().join("shelf")).unwrap());
        library
            .store_original(&"写す途中の実体".as_bytes().to_vec().into())
            .unwrap();
        let four = NaiveTime::from_hms_opt(4, 0, 0);
        let new = || {
            Backups::new(
                Arc::clone(&library),
                paths.clone(),
                plan(four, None),
                silent(),
            )
        };
        let backups = new();
        // 動いていない間の中止は、次の写しを止めない。
        assert!(!backups.cancel());
        let (_, last) = backups.work(at(20, 4), &|| false).unwrap();
        assert_eq!(last, Some(at(20, 4)));
        backups.progress().running = true;
        assert!(backups.cancel());
        assert!(backups.status().stopping);
        // 動いているサーバーに頼んだコマンドも、待たせたままにしない。
        let request = Uuid::now_v7();
        fs::write(request_path(&paths), request.to_string()).unwrap();
        let (failed, last) = backups.work(at(21, 4), &|| false).unwrap();
        backups.finish();
        assert!(!failed);
        assert_eq!(last, Some(at(21, 4)));
        assert!(!due(at(21, 5), four, last));
        assert!(due(at(22, 5), four, last));
        let saved = Attempt::load(&paths).unwrap();
        assert_eq!((saved.request, saved.describe().1), (Some(request), false));
        assert_eq!(requested(&paths), None);
        let status = backups.status();
        assert!(!status.stopping && !status.failed);
        assert_eq!(status.stopped_at.unwrap().naive_local(), at(21, 4));
        assert_eq!(status.last_at.unwrap().naive_local(), at(20, 4));
        assert_eq!(names(&paths, library.id).unwrap(), ["2026-12-20-040000"]);
        // 作りかけは裏で消える。
        let unfinished = || {
            fs::read_dir(directory(root.path(), &library))
                .unwrap()
                .filter(|entry| {
                    let name = entry.as_ref().unwrap().file_name();
                    name.to_string_lossy().ends_with(".part")
                })
                .count()
        };
        let started = Instant::now();
        while unfinished() > 0 {
            assert!(started.elapsed() < Duration::from_secs(15));
            std::thread::sleep(Duration::from_millis(20));
        }
        // 再起動しても、その日の分は作り直さない。次に作れれば、中止した印は消える。
        let next = new();
        let newest = next.refresh().unwrap();
        assert_eq!(next.settled(newest), Some(at(21, 4)));
        next.work(at(22, 4), &|| false).unwrap();
        assert_eq!(next.status().stopped_at, None);
    }

    #[cfg(windows)]
    #[test]
    fn stopping_the_command_keeps_the_copy_and_does_not_run_it_again() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        let library = Arc::new(Library::create(&root.path().join("shelf")).unwrap());
        let command = plan(None, Some(&["cmd", "/c", "ping -n 60 127.0.0.1"]));
        let new = || {
            Arc::new(Backups::new(
                Arc::clone(&library),
                paths.clone(),
                command.clone(),
                silent(),
            ))
        };
        let stop_when_waiting = |backups: &Arc<Backups>| {
            let backups = Arc::clone(backups);
            std::thread::spawn(move || {
                let waiting = || {
                    let progress = backups.progress();
                    progress.running
                        && progress.attempt.as_ref().and_then(|one| one.after)
                            == Some(AfterResult::Pending)
                };
                while !waiting() {
                    std::thread::sleep(Duration::from_millis(10));
                }
                assert!(backups.cancel());
            })
        };
        let started = Instant::now();
        let backups = new();
        backups.progress().running = true;
        let stopper = stop_when_waiting(&backups);
        backups.work(at(20, 4), &|| false).unwrap();
        stopper.join().unwrap();
        backups.finish();
        let check = |backups: &Backups| {
            let status = backups.status();
            assert_eq!((status.copies, status.after), (1, None));
            assert!(!status.failed && !status.stopping);
            assert!(status.stopped_at.is_some());
        };
        check(&backups);
        // 前の起動から持ち越したコマンドも中止できる。
        let mut saved = Attempt::load(&paths).unwrap();
        (saved.after, saved.stopped) = (Some(AfterResult::Pending), false);
        saved.save(&paths).unwrap();
        let next = new();
        next.refresh().unwrap();
        let stopper = stop_when_waiting(&next);
        next.resume_after(&|| false);
        stopper.join().unwrap();
        check(&next);
        new().resume_after(&|| panic!("もう動かさない"));
        assert!(started.elapsed() < Duration::from_secs(40));
    }

    #[test]
    fn the_schedule_is_due_once_a_day() {
        let four = NaiveTime::from_hms_opt(4, 0, 0);
        assert!(!due(at(20, 3), four, None));
        assert!(due(at(20, 5), four, None));
        assert!(due(at(20, 5), four, Some(at(19, 4))));
        assert!(!due(at(20, 5), four, Some(at(20, 4))));
        // 予定より前に頼まれて作った写しは、その日の予定の代わりにしない。
        assert!(due(at(20, 5), four, Some(at(20, 2))));
        // 時刻の無い古い名前は、その日の予定で作ったもの。
        assert!(!due(at(20, 5), four, Some(at(20, 0))));
        assert!(!due(at(20, 5), None, None));
    }

    #[test]
    fn the_last_copy_of_a_day_then_of_a_week_is_kept() {
        // 2026-12-21 は月曜日。
        let copies = [
            at(24, 12),
            at(24, 4),
            at(23, 4),
            at(22, 4),
            at(20, 4),
            at(18, 4),
            at(13, 4),
            at(6, 4),
        ];
        let named = |copies: &[NaiveDateTime]| {
            copies
                .iter()
                .map(|at| (*at, PathBuf::from(at.to_string())))
                .collect::<Vec<_>>()
        };
        let keep = Keep {
            daily: 2,
            weekly: 3,
        };
        let removed = surplus(named(&copies), keep);
        assert_eq!(
            removed,
            [at(24, 4), at(18, 4), at(6, 4)].map(|at| PathBuf::from(at.to_string()))
        );
    }

    #[test]
    fn settings_changed_on_the_screen_take_effect_and_keep_the_command() {
        let root = tempfile::tempdir().unwrap();
        let library = Arc::new(Library::create(&root.path().join("shelf")).unwrap());
        let paths = paths(root.path());
        fs::write(
            paths.config(),
            "[backup]\ntime = \"04:00\"  # 夜のうちに\nafter = [\"send.exe\"]\n\n[updates]\nenabled = false\n",
        )
        .unwrap();
        let written = || fs::read_to_string(paths.config()).unwrap();
        let read = || {
            let document: toml::Table = toml::from_str(&written()).unwrap();
            let config: BackupConfig = document["backup"].clone().try_into().unwrap();
            config.plan().unwrap()
        };
        let backups = Backups::new(library, paths.clone(), read(), silent());
        let change = |enabled, time: &str, keep, weekly| BackupSettings {
            enabled,
            time: time.into(),
            keep,
            weekly,
        };

        let off = change(false, "05:30", 3, 2);
        assert!(backups.set_settings(&off).unwrap());
        assert_eq!(backups.status().settings, off);
        assert_eq!(backups.plan().daily(), None);
        assert_eq!(read().settings(), off);
        assert_eq!(read().after.unwrap(), ["send.exe"]);
        assert!(written().contains("# 夜のうちに") && written().contains("[updates]"));

        let on = change(true, "05:30", 3, 2);
        assert!(backups.set_settings(&on).unwrap());
        assert_eq!(read().settings(), on);
        // 前の版は `enabled` を知らない。
        let document: toml::Table = toml::from_str(&written()).unwrap();
        assert!(!document["backup"]
            .as_table()
            .unwrap()
            .contains_key("enabled"));

        let before = written();
        for wrong in [
            change(true, "25:00", 3, 2),
            change(true, "05:30", 0, 2),
            change(true, "05:30", 3, 53),
        ] {
            assert!(!backups.set_settings(&wrong).unwrap());
        }
        assert_eq!((written(), backups.status().settings), (before, on));
    }

    #[test]
    fn the_numbers_to_keep_have_limits() {
        let config = |keep, weekly| BackupConfig {
            keep,
            weekly,
            ..BackupConfig::default()
        };
        assert!(config(30, 52).plan().is_ok());
        assert!(config(1, 0).plan().is_ok());
        for (keep, weekly) in [(0, 4), (31, 4), (7, 53)] {
            assert!(config(keep, weekly).plan().is_err());
        }
    }

    #[test]
    fn only_verified_copies_of_this_shelf_are_trimmed() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::create(&root.path().join("shelf")).unwrap();
        let file = library
            .store_original(&"バックアップの試験".as_bytes().to_vec().into())
            .unwrap();
        let one = Keep {
            daily: 1,
            weekly: 0,
        };
        let parent = directory(root.path(), &library);
        let name = |at: NaiveDateTime| at.format(NAME_FORMAT).to_string();
        back_up(
            &library,
            &root.path().join(DIRECTORY),
            at(20, 4),
            Some(one),
            &|| false,
        )
        .unwrap();
        // 時刻を付ける前の名前の写しも、この棚の写しとして整理する。
        let dated = parent.join("2026-12-20");
        fs::rename(parent.join(name(at(20, 4))), &dated).unwrap();
        let unrelated = parent.join("2026-12-19");
        fs::create_dir(&unrelated).unwrap();
        back_up(
            &library,
            &root.path().join(DIRECTORY),
            at(21, 4),
            Some(one),
            &|| false,
        )
        .unwrap();
        assert!(!dated.exists());
        assert!(unrelated.exists());
        let restored = Library::open_backup(&parent.join(name(at(21, 4)))).unwrap();
        restored.verify().unwrap();
        assert_eq!(restored.file(file.id).unwrap(), file);
        assert_eq!(
            Library::backup_identity(&root.path().join("shelf")).unwrap(),
            library.id
        );
    }

    #[test]
    fn unchanged_objects_are_shared_and_a_canceled_copy_is_not_published() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::create(&root.path().join("shelf")).unwrap();
        let kept = library
            .store_original(&"変わらない実体".as_bytes().to_vec().into())
            .unwrap();
        let (first, next, third) = (at(20, 4), at(21, 4), at(22, 4));
        back_up(
            &library,
            &root.path().join(DIRECTORY),
            first,
            Some(WEEK),
            &|| false,
        )
        .unwrap();
        library
            .store_original(&"次の日に増えた実体".as_bytes().to_vec().into())
            .unwrap();
        assert!(back_up(
            &library,
            &root.path().join(DIRECTORY),
            next,
            Some(WEEK),
            &|| true
        )
        .is_err());
        let parent = directory(root.path(), &library);
        let copy = |at: NaiveDateTime| parent.join(at.format(NAME_FORMAT).to_string());
        assert!(!copy(next).exists());
        assert!(copy(first).exists());

        // 前の写しの実体が切れていたら、それは使わず元の棚から写し直す。
        let name = kept.chunks[0].id.to_string();
        let object = |at: NaiveDateTime| {
            copy(at)
                .join("objects/v1")
                .join(&name[..2])
                .join(format!("{name}.obj"))
        };
        back_up(
            &library,
            &root.path().join(DIRECTORY),
            next,
            Some(WEEK),
            &|| false,
        )
        .unwrap();
        // 共有した実体は、片方に書くともう片方にも現れる。
        fs::write(object(next), b"bad").unwrap();
        assert_eq!(fs::read(object(first)).unwrap(), b"bad");
        back_up(
            &library,
            &root.path().join(DIRECTORY),
            third,
            Some(WEEK),
            &|| false,
        )
        .unwrap();
        Library::open_backup(&copy(third))
            .unwrap()
            .verify()
            .unwrap();
        // 元の棚の実体とは共有しない。
        fs::write(object(third), b"bad").unwrap();
        library.verify().unwrap();
    }

    /// サーバーの停止だけで止まる。
    fn halt(shutdown: &(dyn Fn() -> bool + Sync)) -> Halt<'_> {
        Halt {
            shutdown,
            stop: &|| false,
        }
    }

    fn attempt(paths: &ServerPaths, library: &Library, plan: &Plan) -> Attempt {
        make(paths, library, plan, at(20, 4), &halt(&|| false), |_| {}).unwrap()
    }

    #[cfg(windows)]
    #[test]
    fn the_command_after_a_copy_gets_the_copy_and_its_exit_code_is_kept() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        let library = Library::create(&root.path().join("shelf")).unwrap();
        // 写しの中の名札が見えれば 7、見えなければ 1 で終わる。
        let look = [
            "cmd",
            "/c",
            "if exist {snapshot}\\library.json (exit 7) else (exit 1)",
        ];
        let made = attempt(&paths, &library, &plan(None, Some(&look)));
        assert_eq!(made.after, Some(AfterResult::Exited { code: 7 }));
        assert!(made.database_bytes.unwrap() > 0);
        assert!(!made.describe().1);
        assert_eq!(Attempt::load(&paths), Some(made));
        // 再起動の後も、失敗したことが見える。写し自体は作れている。
        let library = Arc::new(library);
        let status = Backups::new(library, paths, plan(None, None), silent()).status();
        assert_eq!(status.after, Some(AfterResult::Exited { code: 7 }));
        assert!(!status.failed);
    }

    #[test]
    fn a_command_that_cannot_start_does_not_lose_the_copy() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        let library = Library::create(&root.path().join("shelf")).unwrap();
        let missing = root.path().join("missing.exe");
        let command = [missing.to_str().unwrap()];
        let made = attempt(&paths, &library, &plan(None, Some(&command)));
        assert_eq!(made.after, Some(AfterResult::Failed));
        assert_eq!(names(&paths, library.id).unwrap(), ["2026-12-20-040000"]);
    }

    #[cfg(windows)]
    #[test]
    fn a_stopped_command_is_run_again_for_the_same_copy() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        let library = Arc::new(Library::create(&root.path().join("shelf")).unwrap());
        let sleeper = ["cmd", "/c", "ping -n 60 127.0.0.1"];
        let limit = Duration::from_millis(300);
        let words = sleeper.map(String::from);
        let started = Instant::now();
        assert_eq!(
            run_after(&words, root.path(), library.id, limit, &|| false),
            Some(AfterResult::Failed)
        );
        // コマンドを動かし始めてから止める。
        let copied = AtomicBool::new(false);
        let stopped = make(
            &paths,
            &library,
            &plan(None, Some(&sleeper)),
            at(20, 4),
            &halt(&|| copied.load(Ordering::Relaxed)),
            |_| copied.store(true, Ordering::Relaxed),
        );
        assert_eq!(stopped, None);
        assert!(started.elapsed() < Duration::from_secs(30));
        assert_eq!(
            Attempt::load(&paths).unwrap().after,
            Some(AfterResult::Pending)
        );
        let next = Backups::new(
            Arc::clone(&library),
            paths.clone(),
            plan(None, Some(&["cmd", "/c", "exit 0"])),
            silent(),
        );
        next.resume_after(&|| false);
        let done = Attempt::load(&paths).unwrap();
        assert_eq!(done.after, Some(AfterResult::Exited { code: 0 }));
        assert_eq!(done.at, at(20, 4));
        assert_eq!(names(&paths, library.id).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_running_server_answers_the_backup_command() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        let library = Arc::new(Library::create(&paths.shelf()).unwrap());
        let shelf: ReaderShelfConfig = toml::from_str(&format!(
            "library_id = \"{}\"\nsync_epoch = \"{}\"",
            library.id,
            Uuid::now_v7()
        ))
        .unwrap();
        let asked = |plan: Plan| {
            let (paths, shelf) = (paths.clone(), shelf.clone());
            tokio::task::spawn_blocking(move || command(&paths, &shelf, &plan))
        };
        let lock = super::super::lock_server(&paths).unwrap();
        let backups = Arc::new(Backups::new(
            Arc::clone(&library),
            paths.clone(),
            plan(None, None),
            silent(),
        ));
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(run(Arc::clone(&backups), stopped));
        let made = tokio::time::timeout(Duration::from_secs(30), asked(plan(None, None)))
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(made.request.is_some() && made.describe().1);
        assert_eq!(requested(&paths), None);
        stop.send(()).unwrap();
        task.await.unwrap();
        drop((backups, lock));
        drop(library);
        // 止まっていれば、コマンドが自分で作る。
        tokio::time::sleep(Duration::from_millis(1_100)).await;
        let own = asked(plan(None, None)).await.unwrap().unwrap();
        assert_eq!(own.request, None);
        assert!(own.at > made.at);
    }

    #[test]
    fn a_command_after_the_copy_needs_a_program() {
        for (text, ok) in [
            ("after = [\"send.exe\", \"{snapshot}\"]", true),
            ("after = []", false),
            ("after = [\" \"]", false),
        ] {
            let config: BackupConfig = toml::from_str(text).unwrap();
            assert_eq!(config.plan().is_ok(), ok, "{text}");
        }
    }
}
