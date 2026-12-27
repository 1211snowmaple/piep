//! 配信中の棚で、監視している作品・作者・シリーズを一日一回確かめ、見つけた分を保存する。
//!
//! 仕事の記録は棚の中にあり、デスクトップ版から届く棚にはデスクトップ版の仕事も載っている。
//! 取り違えて続けないように、サーバーが始めた仕事は棚の外に控え、それだけを再開する。
//!
//! 携帯からは、予定を待たずに確認を始められる。頼まれた確認は棚の外に控え、予定の有無に関わらず最後まで行う。
//!
//! 携帯から頼まれた保存も、同じ係が一つずつ片付ける。待っている人がいるので定期の確認を区切って
//! 先に行い、済んだら続きに戻る。

use super::super::durable::write_atomic;
use super::super::save_requests::{Finished, SaveDesk, Work};
use super::super::update::set_value_kept;
use super::notify::{Detail, Event, Notifier};
use super::{edit_config, ServerPaths};
use crate::auth::saved::{Vault, SOURCES};
use crate::commands::update_jobs::{self, JobEvents, JobHost, Pace, SaveResult, SaveTrouble};
use crate::library::Library;
use crate::models::{
    StartUpdateJobRequest, UpdateJobItemInput, UpdateJobProgressDelta, UpdateJobSnapshot,
};
use crate::AppState;
use chrono::{Local, NaiveDate, NaiveDateTime, NaiveTime};
use piep_mobile_api::{MobileUpdateCheck, MobileUpdateRun, MobileUpdateSource};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const DEFAULT_TIME: &str = "03:00";
/// 起動が予定より遅かったとき、始めるまで空ける時間。
const CATCH_UP_DELAY: chrono::Duration = chrono::Duration::minutes(5);
/// 毎日同じ秒に取得元へ行かないよう、予定からずらす幅。
const SPREAD_SECONDS: u128 = 30 * 60;
/// 停止のとき、取得中の作品が区切れるのを待つ上限。過ぎても、次の起動でその作品からやり直す。
const STOP_LIMIT: Duration = Duration::from_secs(60);

/// 頼まれた確認が動いている間に、次の取得元へ進めるかを見る間隔。
const ASKED_POLL: Duration = Duration::from_secs(2);

/// 取得元ごとに、一回に確かめる数。残りは次の回に回す。
const CHECK_LIMIT: usize = 2_000;

/// 知らせる文に題を並べる作品の数。
const NAMED_WORKS: usize = 3;

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct UpdatesConfig {
    enabled: bool,
    time: String,
}

impl Default for UpdatesConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            time: DEFAULT_TIME.into(),
        }
    }
}

impl UpdatesConfig {
    pub(super) fn schedule(&self) -> Result<Schedule, String> {
        parse_time(&self.time)
            .map(|at| Schedule {
                enabled: self.enabled,
                at,
            })
            .ok_or_else(|| "server.toml の updates.time は時:分で指定してください".into())
    }
}

pub(crate) fn parse_time(text: &str) -> Option<NaiveTime> {
    NaiveTime::parse_from_str(text, "%H:%M").ok()
}

/// いつ確かめるか。切っている間も時刻は覚えておく。
#[derive(Debug, Clone, Copy)]
pub(crate) struct Schedule {
    pub enabled: bool,
    pub at: NaiveTime,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            enabled: false,
            at: parse_time(DEFAULT_TIME).unwrap_or_default(),
        }
    }
}

/// 携帯から頼まれて、まだ始めていない確認。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Asked {
    new_works_only: bool,
}

/// サーバーが最後に行った確認。取得元ごとに一つの仕事に分け、順に動かす。
/// 片方の取得元が応えなくても、もう片方は続けられる。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LastRun {
    day: NaiveDate,
    /// UNIX 時刻のミリ秒。
    started_at: i64,
    /// 最後に定期の確認を始めた日。
    scheduled: Option<NaiveDate>,
    /// 携帯から頼まれて始めた。
    asked: bool,
    new_works_only: bool,
    runs: Vec<SourceRun>,
    /// まだ始めていない取得元。
    remaining: Vec<String>,
    /// 一回で終わらなかった取得元が、次に始める所。
    cursors: BTreeMap<String, Cursor>,
    /// サーバーの停止で区切った。次の起動で続ける。
    interrupted: bool,
    /// 終わったことを知らせた。
    #[serde(default)]
    reported: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct SourceRun {
    source: String,
    /// 確かめる相手が無ければ無い。
    job: Option<String>,
    /// 最後まで進んだときに、次の回が始める所。
    next: Cursor,
}

/// 次の回は、控えた相手の後ろから始めて一周する。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Cursor {
    /// 確かめる作品・作者・シリーズ。
    checks: Option<String>,
    /// 前に見つけたまま保存していない候補。
    candidates: Option<String>,
}

impl LastRun {
    /// いちばん新しく始めた仕事。前のものは、次を始める前に終わっている。
    fn current(&self) -> Option<&str> {
        self.runs.last()?.job.as_deref()
    }
}

/// 項目の並びと続きの位置を決める名前。
fn item_key(item_type: &str, target_type: Option<&str>, source_id: Option<&str>) -> String {
    let target_type = target_type.unwrap_or_default();
    format!(
        "{item_type}:{target_type}:{}",
        source_id.unwrap_or_default()
    )
}

/// 名前の順に並べ、`after` の次が先頭に来るように回す。
fn turn(items: &mut [UpdateJobItemInput], after: Option<&str>) {
    let key = |item: &UpdateJobItemInput| {
        item_key(
            &item.item_type,
            item.target_type.as_deref(),
            item.source_id.as_deref(),
        )
    };
    items.sort_by_cached_key(key);
    let start = after.map_or(0, |after| {
        items.partition_point(|item| key(item).as_str() <= after)
    });
    items.rotate_left(start);
}

/// 一つの取得元の分を、`after` の後ろから `limit` 件まで選ぶ。最後まで進んだときの次の始まりも返す。
///
/// いつも先頭から始めると、一回で終わらないときに後ろの作品がずっと確かめられない。
/// 仕事の記録は棚の入れ替えで消えるので、確かめた時刻ではなく、どこまで進んだかで続きを決める。
fn portion(
    items: Vec<UpdateJobItemInput>,
    source: &str,
    after: &Cursor,
    limit: usize,
) -> (Vec<UpdateJobItemInput>, Cursor) {
    let (mut candidates, mut checks): (Vec<_>, Vec<_>) = items
        .into_iter()
        .filter(|item| item.source.as_deref() == Some(source))
        .partition(|item| item.item_type == "candidate");
    turn(&mut checks, after.checks.as_deref());
    turn(&mut candidates, after.candidates.as_deref());
    let mut next = Cursor::default();
    if checks.len() > limit {
        checks.truncate(limit);
        next.checks = checks.last().map(|item| {
            item_key(
                &item.item_type,
                item.target_type.as_deref(),
                item.source_id.as_deref(),
            )
        });
    }
    // 候補は確かめる数に含めない（保存の上限が別にある）。
    checks.extend(candidates);
    (checks, next)
}

/// 進み具合はサーバーの記録へ残す。一件ごとの変化は棚の仕事の記録にある。
struct LogEvents;

impl JobEvents for LogEvents {
    fn snapshot(&self, snapshot: UpdateJobSnapshot) {
        log::info!(
            "定期の更新確認: {}（{}/{} 件、保存 {} 件、失敗 {} 件）",
            snapshot.status,
            snapshot.processed,
            snapshot.totals,
            snapshot.saved_count,
            snapshot.error_count
        );
    }

    fn progress(&self, _progress: UpdateJobProgressDelta) {}
}

/// 管理の口で返す、定期の更新確認の様子。鍵は含まない。
#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdatesStatus {
    /// 配っている棚があり、定期の確認を入れられるか。
    available: bool,
    enabled: bool,
    /// 始める時刻（`03:00`）。
    time: String,
    /// 預かっている取得元。
    credentials: Vec<&'static str>,
    last_run: Option<LastRunStatus>,
    /// 次に始める日。切っているときは無い。
    next_day: Option<NaiveDate>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct LastRunStatus {
    day: NaiveDate,
    runs: Vec<SourceStatus>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceStatus {
    source: String,
    /// 仕事の状態。確かめる相手が無かったときと、棚が入れ替わって記録が無いときは無い。
    status: Option<String>,
    processed: i64,
    totals: i64,
    saved: i64,
    errors: i64,
    /// 今の接続では読めないなどで、取りに行くのを見合わせている件数。前の回から続くものも含む。
    held: i64,
}

fn held_sources(vault: &Vault) -> Vec<&'static str> {
    let connected = vault.status();
    SOURCES
        .into_iter()
        .filter(|source| match *source {
            "pixiv" => connected.pixiv.is_some(),
            _ => connected.fanbox.is_some(),
        })
        .collect()
}

/// 監視している相手を全部確かめ、見つけた分を保存する依頼。
fn check_everything(new_works_only: bool) -> StartUpdateJobRequest {
    StartUpdateJobRequest {
        scope: "all".into(),
        mode: "auto_save".into(),
        work_ids: None,
        target_ids: None,
        watch_saved: Some(false),
        new_works_only: Some(new_works_only),
        adhoc_targets: None,
    }
}

pub(crate) fn updates_status(updates: Option<&ScheduledUpdates>, vault: &Vault) -> UpdatesStatus {
    let schedule = updates.map(ScheduledUpdates::schedule).unwrap_or_default();
    let last_run = updates.and_then(|updates| {
        updates
            .last_status()
            .inspect_err(|error| log::warn!("{error}"))
            .ok()
            .flatten()
    });
    let today = Local::now().date_naive();
    UpdatesStatus {
        available: updates.is_some(),
        enabled: schedule.enabled,
        time: schedule.at.format("%H:%M").to_string(),
        credentials: held_sources(vault),
        next_day: schedule
            .enabled
            .then(|| next_day(today, last_run.as_ref().map(|run| run.day))),
        last_run,
    }
}

/// 次に始める日。今日の分をもう始めていれば明日になる。
fn next_day(today: NaiveDate, last: Option<NaiveDate>) -> NaiveDate {
    if last.is_some_and(|last| last >= today) {
        today + chrono::Days::new(1)
    } else {
        today
    }
}

pub(crate) struct ScheduledUpdates {
    host: JobHost,
    schedule: Mutex<Schedule>,
    record: PathBuf,
    asked: PathBuf,
    vault: Arc<Vault>,
    /// 頼まれて保存している最中の仕事。
    saving: Mutex<Option<String>>,
}

impl ScheduledUpdates {
    pub(crate) fn new(
        library: Arc<Library>,
        root: &Path,
        state: &Path,
        schedule: Schedule,
        vault: Arc<Vault>,
    ) -> Self {
        let work_root = root.join("fetch-workdirs");
        if let Err(error) = crate::fetch_workdirs::sweep(&work_root) {
            log::warn!("取得の作業領域を回収できません: {error}");
        }
        let shelf = Arc::new(crate::commands::shelf::Shelf::with_library(library));
        Self {
            host: JobHost {
                state: Arc::new(AppState::new(shelf, work_root)),
                events: Arc::new(LogEvents),
                pace: Pace::UNATTENDED,
            },
            schedule: Mutex::new(schedule),
            record: state.join("scheduled-updates.json"),
            asked: state.join("asked-update-check.json"),
            vault,
            saving: Mutex::new(None),
        }
    }

    fn schedule(&self) -> Schedule {
        *self
            .schedule
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    /// 予定を変える。`server.toml` に書き戻し、再起動せずに効かせる。
    pub(crate) fn set_schedule(&self, paths: &ServerPaths, next: Schedule) -> Result<(), String> {
        // 保存と反映を同じ順にする。変更が重なっても、ファイルと動いている側に同じ値が残る。
        let mut schedule = self
            .schedule
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        edit_config(paths, |path| {
            let text = std::fs::read_to_string(path).map_err(|error| error.to_string())?;
            let mut document: toml_edit::DocumentMut = text
                .parse()
                .map_err(|error: toml_edit::TomlError| error.to_string())?;
            let settings = document
                .entry("updates")
                .or_insert(toml_edit::Item::Table(toml_edit::Table::new()))
                .as_table_like_mut()
                .ok_or("定期の更新確認の設定が不正です")?;
            set_value_kept(settings, "enabled", next.enabled.into());
            set_value_kept(settings, "time", next.at.format("%H:%M").to_string().into());
            write_atomic(path, document.to_string().as_bytes())
        })?;
        *schedule = next;
        Ok(())
    }

    fn last_run(&self) -> Result<Option<LastRun>, String> {
        match std::fs::read(&self.record) {
            // 壊れた記録で毎日の確認が止まり続けないよう、無かったものとして始め直す。
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)
                .inspect_err(|error| log::warn!("定期の更新確認の記録を読めません: {error}"))
                .ok()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("定期の更新確認の記録を読めません: {error}")),
        }
    }

    fn last_status(&self) -> Result<Option<LastRunStatus>, String> {
        let run = self.last_run()?;
        Ok(run.map(|run| LastRunStatus {
            day: run.day,
            runs: self.source_statuses(run.runs),
        }))
    }

    fn source_statuses(&self, runs: Vec<SourceRun>) -> Vec<SourceStatus> {
        runs.into_iter()
            .map(|run| {
                // 棚が入れ替わると、前の棚の仕事の記録は無い。
                let job = run
                    .job
                    .and_then(|job| self.host.state.jobs().update_job_snapshot(&job).ok());
                SourceStatus {
                    source: run.source,
                    processed: job.as_ref().map_or(0, |job| job.processed),
                    totals: job.as_ref().map_or(0, |job| job.totals),
                    saved: job.as_ref().map_or(0, |job| job.saved_count),
                    errors: job.as_ref().map_or(0, |job| job.error_count),
                    held: job
                        .as_ref()
                        .map_or(0, |job| job.held_count + job.known_held_count),
                    status: job.map(|job| job.status),
                }
            })
            .collect()
    }

    /// 携帯から頼まれた、まだ始めていない確認。
    fn asked(&self) -> Result<Option<Asked>, String> {
        match std::fs::read(&self.asked) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes).ok()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("頼まれた確認の控えを読めません: {error}")),
        }
    }

    /// 予定を待たずに確かめるよう頼む。待っているか動いている間は、それで足りるので重ねない。
    pub(crate) fn ask(&self, new_works_only: bool) -> Result<(), String> {
        if self.checking(self.last_run()?.as_ref())? {
            return Ok(());
        }
        let bytes =
            serde_json::to_vec(&Asked { new_works_only }).map_err(|error| error.to_string())?;
        write_atomic(&self.asked, &bytes)
    }

    fn checking(&self, last: Option<&LastRun>) -> Result<bool, String> {
        Ok(self.asked()?.is_some()
            || last.is_some_and(|run| {
                run.interrupted
                    || run.asked && !run.remaining.is_empty()
                    || run.current().is_some_and(update_jobs::is_running)
            }))
    }

    /// 携帯に見せる様子。
    pub(crate) fn phone_status(&self, allowed: bool) -> Result<MobileUpdateCheck, String> {
        let last = self.last_run()?;
        Ok(MobileUpdateCheck {
            allowed,
            sources: held_sources(&self.vault)
                .into_iter()
                .map(str::to_owned)
                .collect(),
            checking: self.checking(last.as_ref())?,
            last: last.map(|run| MobileUpdateRun {
                started_at: run.started_at,
                new_works_only: run.new_works_only,
                runs: self
                    .source_statuses(run.runs)
                    .into_iter()
                    .map(|run| MobileUpdateSource {
                        source: run.source,
                        status: run.status,
                        processed: run.processed,
                        totals: run.totals,
                        saved: run.saved,
                        errors: run.errors,
                    })
                    .collect(),
            }),
        })
    }

    fn remember(&self, run: &LastRun) -> Result<(), String> {
        let bytes = serde_json::to_vec(run).map_err(|error| error.to_string())?;
        write_atomic(&self.record, &bytes)
    }

    /// 前の起動で途中になった仕事を続ける。棚が入れ替わって仕事の記録が無ければ、次の予定に任せる。
    async fn resume(&self) -> Result<(), String> {
        let last = self.last_run()?;
        let job = last
            .as_ref()
            .and_then(|run| run.current().map(str::to_owned));
        // 落ちたときは「途中」と控える間が無い。棚に残った状態からも見分ける。
        let status = job
            .as_deref()
            .and_then(|job| self.host.state.jobs().update_job_status_value(job).ok());
        let unfinished = match status.as_deref() {
            Some("queued" | "running") => true,
            Some("paused") => last.as_ref().is_some_and(|run| run.interrupted),
            _ => false,
        };
        // 届いた棚に載っていたデスクトップ版の仕事が「実行中」のままだと、新しい仕事を始められない。
        self.host.state.jobs().recover_update_jobs_on_startup()?;
        let Some(mut run) = last else {
            return Ok(());
        };
        let interrupted = std::mem::take(&mut run.interrupted);
        let goes_on = unfinished && (run.asked || self.schedule().enabled);
        let resumed = match job.filter(|_| goes_on) {
            Some(job) => {
                update_jobs::resume_job(&self.host, &job, false, self.vault.update_credentials())
                    .await
            }
            None => Ok(()),
        };
        // 続けられなくても「途中」のままにしない。残すと、次に頼まれた確認まで受け付けなくなる。
        if interrupted {
            self.remember(&run)?;
        }
        resumed
    }

    /// 終わった仕事がどこまで進んだかを控える。棚が入れ替わって記録が無ければ、同じ所からやり直す。
    fn settle(&self, run: &mut LastRun) -> Result<(), String> {
        let Some(last) = run.runs.last() else {
            return Ok(());
        };
        let mut next = last.next.clone();
        if let Some(job) = last.job.as_deref() {
            let jobs = self.host.state.jobs();
            let Ok(status) = jobs.update_job_status_value(job) else {
                return Ok(());
            };
            if matches!(status.as_str(), "paused" | "auth_required") {
                // 止まった相手の次から始める。同じ相手でまた止まっても、その後ろまで届く。
                if let Some(item) = jobs.waiting_item(job)? {
                    let key = item_key(
                        &item.item_type,
                        item.target_type.as_deref(),
                        item.source_id.as_deref(),
                    );
                    if item.item_type == "candidate" {
                        next.candidates = Some(key);
                    } else {
                        next.checks = Some(key);
                    }
                }
            }
        }
        // 新作だけの確認は相手の並びが違うので、全部の確認の続きの位置に触れない。
        if !run.new_works_only {
            run.cursors.insert(last.source.clone(), next);
        }
        Ok(())
    }

    /// 頼まれた確認か、`due` の日の定期の確認で、まだ始めていない取得元があれば一つ始める。
    /// 前の仕事が動いていれば待つ。
    async fn advance(&self, due: Option<NaiveDate>) -> Result<Progress, String> {
        let mut last = self.last_run()?;
        if let Some(run) = &mut last {
            if run.current().is_some_and(update_jobs::is_running) {
                return Ok(Progress::working(run));
            }
            let before = run.clone();
            self.settle(run)?;
            if *run != before {
                self.remember(run)?;
            }
        }
        let asked = self.asked()?;
        let scheduled = last.as_ref().and_then(|run| run.scheduled);
        // 切ったあとや日付が変わったあとの、途中の定期の確認は続けない。
        let mut run = match last {
            Some(run)
                if !run.remaining.is_empty()
                    && (run.asked || due.is_some_and(|day| scheduled >= Some(day))) =>
            {
                run
            }
            last => {
                let now = Local::now();
                let (day, scheduled) = match (asked, due) {
                    (Some(_), _) => (now.date_naive(), scheduled),
                    (None, Some(day)) if scheduled < Some(day) => (day, Some(day)),
                    _ => return Ok(Progress::Idle),
                };
                let remaining = held_sources(&self.vault);
                if remaining.is_empty() {
                    log::warn!("取得元の接続を預かっていないため、定期の更新確認を行えません");
                }
                LastRun {
                    day,
                    started_at: now.timestamp_millis(),
                    scheduled,
                    asked: asked.is_some(),
                    new_works_only: asked.is_some_and(|asked| asked.new_works_only),
                    runs: Vec::new(),
                    remaining: remaining.into_iter().map(str::to_owned).collect(),
                    cursors: last.map(|run| run.cursors).unwrap_or_default(),
                    interrupted: false,
                    reported: false,
                }
            }
        };
        let Some(source) = run.remaining.first().cloned() else {
            self.remember(&run)?;
            self.forget_asked()?;
            return Ok(Progress::Idle);
        };
        let after = match run.new_works_only {
            true => Cursor::default(),
            false => run.cursors.get(&source).cloned().unwrap_or_default(),
        };
        let mut next = Cursor::default();
        let started = update_jobs::start_check(
            &self.host,
            check_everything(run.new_works_only),
            self.vault.update_credentials(),
            |items| {
                let (items, cursor) = portion(items, &source, &after, CHECK_LIMIT);
                next = cursor;
                items
            },
        )
        .await?;
        run.remaining.remove(0);
        run.runs.push(SourceRun {
            source,
            job: started.map(|snapshot| snapshot.job_id),
            next,
        });
        run.interrupted = false;
        self.remember(&run)?;
        self.forget_asked()?;
        Ok(Progress::working(&run))
    }

    /// 全部の取得元を終えた確認の結果を、一度だけ知らせる。
    fn report(&self, notifier: &Notifier) -> Result<(), String> {
        let Some(mut run) = self.last_run()? else {
            return Ok(());
        };
        if run.reported
            || run.interrupted
            || !run.remaining.is_empty()
            || run.current().is_some_and(update_jobs::is_running)
        {
            return Ok(());
        }
        run.reported = true;
        self.remember(&run)?;
        let saved = self.saved_works(&run.runs)?;
        // 携帯の「新作・改稿」に出る、同じ確認の時刻で知らせる。
        let started_at = run.started_at;
        if let Some((event, text)) = summary(&self.source_statuses(run.runs)) {
            let detail = Detail {
                at: Some(started_at),
                ..Detail::default()
            };
            notifier.tell_with(event, text, detail);
        }
        // 途中で止まった確認でも、保存できた分は知らせる。
        if !saved.is_empty() {
            let text = format!("{} 作品", saved.len());
            let detail = Detail {
                at: Some(started_at),
                ..self.introduce(&saved)
            };
            notifier.tell_with(Event::WorksSaved, text, detail);
        }
        Ok(())
    }

    /// 確認で保存した作品。同じ作品を二度保存していても一つに数える。
    fn saved_works(&self, runs: &[SourceRun]) -> Result<Vec<Work>, String> {
        let mut saved = Vec::new();
        for job in runs.iter().filter_map(|run| run.job.as_deref()) {
            for item in self.host.state.jobs().list_update_job_item_states(job)? {
                let (Some(source), Some(source_id)) = (item.source, item.source_id) else {
                    continue;
                };
                let work = Work { source, source_id };
                if item.status == "saved" && !saved.contains(&work) {
                    saved.push(work);
                }
            }
        }
        Ok(saved)
    }

    /// 携帯に見せる、保存した作品の紹介。一つだけなら、押したときにその作品を開く。
    fn introduce(&self, saved: &[Work]) -> Detail {
        let titles: Vec<_> = saved
            .iter()
            .take(NAMED_WORKS)
            .filter_map(|work| self.title(work))
            .map(|title| format!("『{title}』"))
            .collect();
        let rest = saved.len() - titles.len();
        let text = match (titles.is_empty(), rest) {
            (true, _) => None,
            (false, 0) => Some(titles.concat()),
            (false, rest) => Some(format!("{} ほか {rest} 作品", titles.concat())),
        };
        Detail {
            text,
            work: match saved {
                [work] => Some(work.clone()),
                _ => None,
            },
            ..Detail::default()
        }
    }

    fn title(&self, work: &Work) -> Option<String> {
        let library = self.host.state.shelf.library().ok()?;
        update_jobs::saved_card(&library, &work.source, &work.source_id)
            .ok()?
            .map(|card| card.title)
    }

    /// 頼まれた確認を記録に移したので、控えを消す。
    fn forget_asked(&self) -> Result<(), String> {
        match std::fs::remove_file(&self.asked) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                Err(format!("頼まれた確認の控えを消せません: {error}"))
            }
            _ => Ok(()),
        }
    }

    /// 定期の確認を、取得中の作品で区切って止める。止めたら `true`。
    async fn stop(&self) -> Result<bool, String> {
        let Some(mut run) = self.last_run()? else {
            return Ok(false);
        };
        let Some(job) = run.current().map(str::to_owned) else {
            return Ok(false);
        };
        if !update_jobs::is_running(&job) {
            return Ok(false);
        }
        // 控えてから止める。逆だと、間で落ちたときに人が止めた仕事と見分けられない。
        run.interrupted = true;
        self.remember(&run)?;
        self.interrupt(&job).await?;
        Ok(true)
    }

    async fn interrupt(&self, job: &str) -> Result<(), String> {
        if !update_jobs::interrupt_job(&self.host, job, STOP_LIMIT).await? {
            log::warn!(
                "取得中の作品が区切れないまま進みます。続けるときはその作品からやり直します"
            );
        }
        Ok(())
    }

    fn set_saving(&self, job: Option<String>) -> Option<String> {
        std::mem::replace(
            &mut *self
                .saving
                .lock()
                .unwrap_or_else(|error| error.into_inner()),
            job,
        )
    }

    /// 頼まれた保存をすべて片付ける。途中でこの処理が捨てられたら、`stop_saving` で仕事を区切る。
    async fn serve(&self, desk: &SaveDesk, notifier: &Notifier) -> Result<(), String> {
        if desk.next()?.is_none() {
            return Ok(());
        }
        let stopped = self.stop().await?;
        let saved = self.save_waiting(desk, notifier).await;
        // 途中で失敗しても、区切った確認は続ける。
        if stopped {
            self.resume().await?;
        }
        saved
    }

    async fn save_waiting(&self, desk: &SaveDesk, notifier: &Notifier) -> Result<(), String> {
        while let Some(work) = desk.next()? {
            desk.begin(&work)?;
            let (status, reason, title) = match self.save(&work).await {
                Ok(SaveResult::Saved { title, complete }) => {
                    ("saved", (!complete).then_some("incomplete"), title)
                }
                Ok(SaveResult::Attention(trouble)) => {
                    let reason = match trouble {
                        SaveTrouble::AuthRequired => "auth_required",
                        SaveTrouble::Restricted => "restricted",
                        SaveTrouble::Missing => "missing",
                        SaveTrouble::SourceBusy => "source_busy",
                        SaveTrouble::Failed => "failed",
                    };
                    ("attention", Some(reason), None)
                }
                // 一つの失敗で、後ろの依頼を待たせ続けない。
                Err(error) => {
                    log::error!("頼まれた保存を行えません: {error}");
                    ("attention", Some("failed"), None)
                }
            };
            let finished = desk.finish(&work, status, reason, title.as_deref())?;
            tell_save(notifier, &work, status, reason, finished);
        }
        Ok(())
    }

    async fn save(&self, work: &Work) -> Result<SaveResult, String> {
        let host = JobHost {
            // 頼んだ人が待っているので、画面から始めた仕事と同じ間隔で引く。
            pace: Pace::ATTENDED,
            ..self.host.clone()
        };
        let job = update_jobs::start_requested_save(
            &host,
            &work.source,
            &work.source_id,
            self.vault.update_credentials(),
        )
        .await?;
        self.set_saving(Some(job.clone()));
        while update_jobs::is_running(&job) {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        self.set_saving(None);
        update_jobs::requested_save_result(&host, &job)
    }

    async fn stop_saving(&self) -> Result<(), String> {
        match self.set_saving(None) {
            Some(job) => self.interrupt(&job).await,
            None => Ok(()),
        }
    }
}

/// 頼まれた保存の結果を、待っていた携帯に知らせる。
fn tell_save(
    notifier: &Notifier,
    work: &Work,
    status: &str,
    reason: Option<&str>,
    finished: Finished,
) {
    let Finished { at, phones } = finished;
    let name = phones
        .iter()
        .find_map(|(_, title)| title.as_ref())
        .map_or_else(
            || format!("{} の作品 {}", source_name(&work.source), work.source_id),
            |title| format!("『{title}』"),
        );
    let saved = status == "saved";
    let (event, outside, text) = match (saved, reason) {
        (true, None) => (Event::SaveFinished, "1 作品", name),
        (true, Some(_)) => (
            Event::SaveFinished,
            "1 作品（一部の画像などが欠けています）",
            format!("{name} 一部の画像などは保存できませんでした"),
        ),
        (false, _) => (Event::SaveFailed, "1 作品", name),
    };
    let detail = Detail {
        text: Some(text),
        work: saved.then(|| work.clone()),
        at: Some(at),
        devices: phones.into_iter().map(|(device, _)| device).collect(),
    };
    notifier.tell_with(event, outside, detail);
}

/// 知らせる文に書く取得元の名前。
fn source_name(source: &str) -> &str {
    match source {
        "fanbox" => "FANBOX",
        other => other,
    }
}

/// 確認の結果を知らせる文。確かめた相手が無ければ無い。
fn summary(runs: &[SourceStatus]) -> Option<(Event, String)> {
    let names = |wanted: &[&str]| {
        runs.iter()
            .filter(|run| {
                run.status
                    .as_deref()
                    .is_some_and(|status| wanted.contains(&status))
            })
            .map(|run| run.source.as_str())
            .collect::<Vec<_>>()
            .join("・")
    };
    let expired = names(&["auth_required"]);
    if !expired.is_empty() {
        let text = format!("{expired}: デスクトップ版で接続し直し、サーバーへ渡し直してください");
        return Some((Event::AuthExpired, text));
    }
    let stopped = names(&["paused", "failed"]);
    if !stopped.is_empty() {
        let text = format!("{stopped}: 次の予定で、続きから確かめます");
        return Some((Event::CheckFailed, text));
    }
    let sum = |count: fn(&SourceStatus) -> i64| runs.iter().map(count).sum::<i64>();
    runs.iter().any(|run| run.status.is_some()).then(|| {
        (
            Event::CheckFinished,
            format!(
                "{} 件を確かめ、{} 件を保存しました（失敗 {} 件）",
                sum(|run| run.processed),
                sum(|run| run.saved),
                sum(|run| run.errors)
            ),
        )
    })
}

/// 確認の進み。頼まれた確認は人が待っているので、次の取得元を早く始める。
#[derive(Debug, Clone, Copy, PartialEq)]
enum Progress {
    Idle,
    Scheduled,
    Asked,
}

impl Progress {
    fn working(run: &LastRun) -> Self {
        if run.asked {
            Self::Asked
        } else {
            Self::Scheduled
        }
    }
}

/// 始める時刻が来ていれば、どの日の分かを返す。
///
/// ずらした分だけ時計を戻して見るので、夜遅い予定が翌日へまたがっても、その日の分として始まる。
fn due_day(
    now: NaiveDateTime,
    at: NaiveTime,
    spread: chrono::Duration,
    started: NaiveDateTime,
) -> Option<NaiveDate> {
    let shifted = now - spread;
    (shifted.time() >= at && now >= started + CATCH_UP_DELAY).then(|| shifted.date())
}

pub(super) async fn run(
    updates: Arc<ScheduledUpdates>,
    desk: Arc<SaveDesk>,
    notifier: Arc<Notifier>,
    mut stop: tokio::sync::oneshot::Receiver<()>,
) {
    let started = Local::now().naive_local();
    let spread =
        chrono::Duration::seconds((uuid::Uuid::new_v4().as_u128() % SPREAD_SECONDS) as i64);
    // 切っていても、前の棚の「実行中」を片付けるために一度は見る。
    if let Err(error) = updates.resume().await {
        log::error!("途中になった定期の更新確認を続けられません: {error}");
    }
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut retry_at = None;
    let mut progress = Progress::Idle;
    loop {
        tokio::select! {
            biased;
            _ = &mut stop => break,
            _ = desk.arrived.notified() => {}
            _ = tick.tick() => {}
            _ = tokio::time::sleep(ASKED_POLL), if progress == Progress::Asked => {}
        }
        tokio::select! {
            biased;
            _ = &mut stop => break,
            served = updates.serve(&desk, &notifier) => if let Err(error) = served {
                log::error!("頼まれた保存を進められません: {error}");
            }
        }
        if retry_at.is_some_and(|retry| tokio::time::Instant::now() < retry) {
            continue;
        }
        let schedule = updates.schedule();
        let due = due_day(Local::now().naive_local(), schedule.at, spread, started)
            .filter(|_| schedule.enabled);
        retry_at = None;
        progress = updates.advance(due).await.unwrap_or_else(|error| {
            log::error!("更新確認を始められません: {error}");
            retry_at = Some(tokio::time::Instant::now() + Duration::from_secs(15 * 60));
            Progress::Idle
        });
        if progress == Progress::Idle {
            if let Err(error) = updates.report(&notifier) {
                log::warn!("更新確認の結果を知らせられません: {error}");
            }
        }
    }
    // 頼まれた保存は「保存中」のまま残り、次の起動でその作品からやり直す。
    if let Err(error) = updates.stop_saving().await {
        log::error!("頼まれた保存を区切れません: {error}");
    }
    if let Err(error) = updates.stop().await {
        log::error!("定期の更新確認を区切れません: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::{LibraryId, WorkSave};
    use crate::server::app_notices::NoticeInbox;

    fn fixture() -> (tempfile::TempDir, ScheduledUpdates) {
        let root = tempfile::tempdir().unwrap();
        let library = Arc::new(Library::create(&root.path().join("shelf")).unwrap());
        library
            .save_readable_work(
                WorkSave {
                    request: LibraryId::now_v7(),
                    provider: "pixiv",
                    key: "1",
                    route: "test",
                    data: &serde_json::json!({"detail":{"title":"手元の作品"},"text":"本文"}),
                    assets: vec![],
                },
                None,
            )
            .unwrap();
        let updates = ScheduledUpdates::new(
            library,
            root.path(),
            root.path(),
            Schedule {
                enabled: true,
                ..Default::default()
            },
            Arc::new(Vault::server()),
        );
        (root, updates)
    }

    /// 手元にある作品の保存なので、取得元へは行かずに終わる仕事。
    fn job(updates: &ScheduledUpdates, status: &str) -> String {
        let id = LibraryId::now_v7().to_string();
        let request = StartUpdateJobRequest {
            scope: "save".into(),
            mode: "save".into(),
            work_ids: None,
            target_ids: None,
            watch_saved: None,
            new_works_only: None,
            adhoc_targets: None,
        };
        let item = UpdateJobItemInput {
            item_type: "candidate".into(),
            source: Some("pixiv".into()),
            source_id: Some("1".into()),
            target_type: Some("work".into()),
            title: "手元の作品".into(),
            payload_json: r#"{"kind":"save"}"#.into(),
            status: "queued".into(),
        };
        let jobs = updates.host.state.jobs();
        jobs.create_update_job(&id, &request, &[item]).unwrap();
        jobs.set_update_job_status(&id, status, None).unwrap();
        id
    }

    fn status(updates: &ScheduledUpdates, job: &str) -> String {
        updates
            .host
            .state
            .jobs()
            .update_job_status_value(job)
            .unwrap()
    }

    fn remember(updates: &ScheduledUpdates, job: &str, interrupted: bool) {
        updates
            .remember(&LastRun {
                day: NaiveDate::from_ymd_opt(2026, 12, 23).unwrap(),
                started_at: Local::now().timestamp_millis(),
                scheduled: NaiveDate::from_ymd_opt(2026, 12, 23),
                asked: false,
                new_works_only: false,
                runs: vec![SourceRun {
                    source: "pixiv".into(),
                    job: Some(job.into()),
                    next: Cursor::default(),
                }],
                remaining: vec![],
                cursors: BTreeMap::new(),
                interrupted,
                reported: false,
            })
            .unwrap();
    }

    async fn finished(updates: &ScheduledUpdates, job: &str) {
        tokio::time::timeout(Duration::from_secs(30), async {
            while update_jobs::is_running(job) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(status(updates, job), "completed");
    }

    #[tokio::test]
    async fn only_the_job_this_server_started_is_continued() {
        let (_root, updates) = fixture();
        // 落ちたまま「実行中」で残った自分の仕事と、棚と一緒に届いたデスクトップ版の仕事。
        let own = job(&updates, "running");
        let shipped = job(&updates, "running");
        remember(&updates, &own, false);
        updates.resume().await.unwrap();
        finished(&updates, &own).await;
        assert_eq!(status(&updates, &shipped), "paused");
        let last = updates.last_status().unwrap().unwrap();
        assert_eq!(last.runs[0].status.as_deref(), Some("completed"));
        assert_eq!((last.runs[0].processed, last.runs[0].totals), (1, 1));
    }

    #[tokio::test]
    async fn a_job_stopped_for_the_restart_continues_but_a_paused_one_waits() {
        let (_root, updates) = fixture();
        let own = job(&updates, "paused");
        remember(&updates, &own, false);
        updates.resume().await.unwrap();
        assert_eq!(status(&updates, &own), "paused");

        remember(&updates, &own, true);
        updates.resume().await.unwrap();
        finished(&updates, &own).await;
        assert!(!updates.last_run().unwrap().unwrap().interrupted);
    }

    #[tokio::test]
    async fn a_check_that_cannot_continue_does_not_block_the_next_one() {
        let (_root, updates) = fixture();
        let own = job(&updates, "paused");
        remember(&updates, &own, true);
        // 台帳へ書けない間は、仕事を続けられない。
        let library = updates.host.state.shelf.library().unwrap();
        let ledger = rusqlite::Connection::open(library.root().join("library.db")).unwrap();
        ledger
            .execute_batch(
                "CREATE TRIGGER refuse BEFORE UPDATE ON execution_jobs
                 WHEN NEW.status='queued' BEGIN SELECT RAISE(ABORT,'refused'); END;",
            )
            .unwrap();
        assert!(updates.resume().await.is_err());
        assert!(!updates.phone_status(true).unwrap().checking);
        updates.ask(false).unwrap();
        assert!(updates.asked().unwrap().is_some());
    }

    #[tokio::test]
    async fn a_record_from_a_replaced_shelf_is_left_to_the_next_schedule() {
        let (_root, updates) = fixture();
        remember(&updates, &LibraryId::now_v7().to_string(), true);
        updates.resume().await.unwrap();
    }

    #[test]
    fn the_next_run_is_tomorrow_once_todays_has_started() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 31).unwrap();
        let tomorrow = today.succ_opt().unwrap();
        assert_eq!(next_day(today, None), today);
        assert_eq!(next_day(today, today.pred_opt()), today);
        assert_eq!(next_day(today, Some(today)), tomorrow);
    }

    #[tokio::test]
    async fn each_source_held_is_checked_once_a_day_and_the_others_are_left_out() {
        let (_root, updates) = fixture();
        let day = NaiveDate::from_ymd_opt(2026, 12, 23).unwrap();
        assert_eq!(updates.advance(Some(day)).await.unwrap(), Progress::Idle);
        assert!(updates.last_run().unwrap().unwrap().runs.is_empty());

        let account = crate::auth::saved::PixivAccount {
            refresh_token: "token".into(),
            web_session: None,
            user_name: "利用者".into(),
        };
        updates.vault.add_pixiv("1", &account).unwrap();
        let next = day.succ_opt().unwrap();
        let ran = updates.advance(Some(next)).await.unwrap();
        assert_eq!(ran, Progress::Scheduled);
        assert_eq!(updates.advance(Some(next)).await.unwrap(), Progress::Idle);
        let last = updates.last_run().unwrap().unwrap();
        // 監視している相手が居ないので、仕事は作らない。
        let expected = SourceRun {
            source: "pixiv".into(),
            job: None,
            next: Cursor::default(),
        };
        assert_eq!((last.day, last.runs), (next, vec![expected]));
        let status = updates_status(Some(&updates), &updates.vault);
        assert_eq!((status.enabled, status.time.as_str()), (true, "03:00"));
        assert_eq!(status.credentials, ["pixiv"]);
        assert_eq!(status.last_run.unwrap().runs[0].status, None);
        updates.stop().await.unwrap();
    }

    #[tokio::test]
    async fn a_check_asked_from_a_phone_runs_once_without_the_schedule() {
        let (root, updates) = fixture();
        let account = crate::auth::saved::PixivAccount {
            refresh_token: "token".into(),
            web_session: None,
            user_name: "利用者".into(),
        };
        updates.vault.add_pixiv("1", &account).unwrap();
        // 前の全部の確認が途中で止まった所。新作だけの確認は、続きの位置を動かさない。
        let own = job(&updates, "paused");
        remember(&updates, &own, false);
        updates.advance(None).await.unwrap();
        let cursors = updates.last_run().unwrap().unwrap().cursors;
        assert!(cursors["pixiv"].candidates.is_some());

        updates.ask(true).unwrap();
        assert!(updates.phone_status(true).unwrap().checking);
        // 待っている間に頼み直しても、内容を差し替えない。
        updates.ask(false).unwrap();
        // 頼まれた確認は棚の外にあり、再起動しても残る。
        let updates = ScheduledUpdates::new(
            updates.host.state.shelf.library().unwrap(),
            root.path(),
            root.path(),
            Schedule::default(),
            Arc::clone(&updates.vault),
        );
        assert_eq!(updates.advance(None).await.unwrap(), Progress::Asked);
        assert_eq!(updates.advance(None).await.unwrap(), Progress::Idle);
        let status = updates.phone_status(false).unwrap();
        assert_eq!((status.allowed, status.checking), (false, false));
        assert_eq!(status.sources, ["pixiv"]);
        let last = status.last.unwrap();
        assert!(last.new_works_only && last.started_at > 0);
        assert_eq!(last.runs.len(), 1);
        let run = updates.last_run().unwrap().unwrap();
        assert_eq!(run.cursors, cursors);
        // 頼まれた確認は、その日の定期の確認の代わりにしない。
        let day = NaiveDate::from_ymd_opt(2026, 12, 24);
        assert!(run.scheduled < day);
        assert_eq!(updates.advance(day).await.unwrap(), Progress::Scheduled);
        assert!(!updates.last_run().unwrap().unwrap().new_works_only);
    }

    #[tokio::test]
    async fn an_asked_check_cut_by_a_restart_continues_with_the_schedule_off() {
        let (_root, updates) = fixture();
        *updates.schedule.lock().unwrap() = Schedule::default();
        let own = job(&updates, "paused");
        remember(&updates, &own, true);
        let mut run = updates.last_run().unwrap().unwrap();
        run.asked = true;
        updates.remember(&run).unwrap();
        assert!(updates.phone_status(true).unwrap().checking);
        updates.resume().await.unwrap();
        finished(&updates, &own).await;
        assert!(!updates.phone_status(true).unwrap().checking);
    }

    #[tokio::test]
    async fn saves_asked_from_a_phone_are_done_in_turn_and_say_how_they_ended() {
        let (root, updates) = fixture();
        let store = crate::server::store::ServerStore::open(&root.path().join("state.db"));
        let store = Arc::new(store.unwrap());
        store.allow_saves("phone", true).unwrap();
        let library = updates.host.state.shelf.library().unwrap().id;
        let library = crate::library::protocol::Id::new(library).unwrap();
        let inbox = Arc::new(NoticeInbox::new(Arc::clone(&store), library));
        let notifier =
            Notifier::start(&[], Some(Arc::clone(&inbox)), Box::new(String::new)).unwrap();
        let desk = SaveDesk::new(store, library);
        let ask = |source: &str, source_id: &str| {
            let work = Work {
                source: source.into(),
                source_id: source_id.into(),
            };
            desk.accept("phone", LibraryId::now_v7(), &work, None)
                .unwrap();
        };
        // 手元にある作品は取りに行かずに済む。接続を預かっていない取得元は、理由を付けて返す。
        ask("pixiv", "1");
        ask("fanbox", "2");
        updates.serve(&desk, &notifier).await.unwrap();
        let ended = |items: Vec<piep_mobile_api::MobileSaveRequest>| {
            items
                .into_iter()
                .map(|item| (item.source_id, item.status, item.reason, item.title))
                .collect::<Vec<_>>()
        };
        let expected = vec![
            (
                "2".to_owned(),
                "attention".to_owned(),
                Some("auth_required".to_owned()),
                None,
            ),
            (
                "1".to_owned(),
                "saved".to_owned(),
                None,
                Some("手元の作品".to_owned()),
            ),
        ];
        assert_eq!(ended(desk.list("phone").unwrap()), expected);
        assert_eq!(desk.next().unwrap(), None);
        // 頼んだ携帯にだけ知らせる。できた作品は押すと開き、できなかったものは一覧を開く。
        let told = inbox.list(Some("phone"), Some(0)).unwrap();
        assert!(!told.waiting);
        let told: Vec<_> = told
            .items
            .iter()
            .map(|item| (item.topic.as_str(), item.page.as_str(), item.text.as_str()))
            .collect();
        assert_eq!(
            told,
            [
                ("saves", "work", "『手元の作品』"),
                ("saves", "saves", "FANBOX の作品 2")
            ]
        );
        assert!(inbox.list(Some("other"), Some(0)).unwrap().items.is_empty());
        // 止まった保存が残って、次の仕事を妨げない。
        ask("fanbox", "2");
        updates.serve(&desk, &notifier).await.unwrap();
        assert_eq!(ended(desk.list("phone").unwrap()), expected);
    }

    #[test]
    fn a_long_list_is_checked_in_turns_without_leaving_anyone_out() {
        let item = |kind: &str, source: &str, id: usize| UpdateJobItemInput {
            item_type: kind.into(),
            source: Some(source.into()),
            source_id: Some(format!("{id:03}")),
            target_type: None,
            title: String::new(),
            payload_json: "{}".into(),
            status: "queued".into(),
        };
        let all = || {
            let mut items: Vec<_> = (0..5).map(|id| item("work", "pixiv", id)).collect();
            items.push(item("work", "fanbox", 9));
            items.push(item("candidate", "pixiv", 7));
            items
        };
        let ids = |items: &[UpdateJobItemInput]| {
            let ids: Vec<_> = items
                .iter()
                .filter_map(|item| item.source_id.clone())
                .collect();
            ids.join(",")
        };
        let (first, cursor) = portion(all(), "pixiv", &Cursor::default(), 2);
        assert_eq!(ids(&first), "000,001,007");
        let (second, cursor) = portion(all(), "pixiv", &cursor, 2);
        assert_eq!(ids(&second), "002,003,007");
        let (third, _) = portion(all(), "pixiv", &cursor, 2);
        assert_eq!(ids(&third), "004,000,007");
        // 途中で止まった次の回は、一回で足りる数でも続きから一周する。
        let stopped = Cursor {
            checks: Some("work::003".into()),
            ..Default::default()
        };
        let (whole, cursor) = portion(all(), "pixiv", &stopped, 10);
        assert_eq!(ids(&whole), "004,000,001,002,003,007");
        assert_eq!(cursor, Cursor::default());
    }

    #[tokio::test]
    async fn a_run_that_stopped_partway_continues_behind_the_item_it_stopped_at() {
        let (_root, updates) = fixture();
        let day = NaiveDate::from_ymd_opt(2026, 12, 23).unwrap();
        let cursor = || updates.last_run().unwrap().unwrap().cursors["pixiv"].clone();
        let own = job(&updates, "paused");
        remember(&updates, &own, false);
        updates.advance(Some(day)).await.unwrap();
        assert_eq!(cursor().candidates.as_deref(), Some("candidate:work:1"));
        assert_eq!(cursor().checks, None);
        // 最後まで進んだら、続きは無い。
        let jobs = updates.host.state.jobs();
        jobs.set_update_job_status(&own, "completed", None).unwrap();
        updates.advance(Some(day)).await.unwrap();
        assert_eq!(cursor(), Cursor::default());
    }

    #[test]
    fn reaching_the_save_limit_leaves_the_rest_for_the_next_run() {
        let (_root, updates) = fixture();
        let jobs = updates.host.state.jobs();
        let id = job(&updates, "running");
        assert_eq!(jobs.close_at_save_limit(&id, 1).unwrap(), 0);
        assert_eq!(jobs.close_at_save_limit(&id, 0).unwrap(), 1);
        let left = jobs.list_update_job_item_states(&id).unwrap();
        assert_eq!(left[0].status, "candidate");
        assert!(jobs.next_update_job_item(&id).unwrap().is_none());
    }

    #[tokio::test]
    async fn turning_the_schedule_off_keeps_its_time_and_other_settings() {
        let (root, updates) = fixture();
        let paths = ServerPaths::new(root.path()).unwrap();
        std::fs::write(paths.config(), "# 残す注記\npublic_url = \"\"\n").unwrap();
        let at = parse_time("05:30").unwrap();
        updates
            .set_schedule(&paths, Schedule { enabled: false, at })
            .unwrap();
        let text = std::fs::read_to_string(paths.config()).unwrap();
        assert!(text.contains("# 残す注記"), "{text}");
        let saved = super::super::load_config(&paths).unwrap().updates.unwrap();
        let schedule = saved.schedule().unwrap();
        assert_eq!((schedule.enabled, schedule.at), (false, at));
        assert_eq!(updates.schedule().at, at);
        // 切っている間は、途中の仕事も続けない。
        let own = job(&updates, "paused");
        remember(&updates, &own, true);
        updates.resume().await.unwrap();
        assert_eq!(status(&updates, &own), "paused");
    }

    #[test]
    fn a_late_schedule_still_belongs_to_its_day() {
        let day = NaiveDate::from_ymd_opt(2026, 12, 23).unwrap();
        let at = |hour, minute| NaiveTime::from_hms_opt(hour, minute, 0).unwrap();
        let spread = chrono::Duration::minutes(20);
        let earlier = day.and_time(at(1, 0));
        let due = |now, planned| due_day(now, planned, spread, earlier);
        assert_eq!(due(day.and_time(at(3, 19)), at(3, 0)), None);
        assert_eq!(due(day.and_time(at(3, 20)), at(3, 0)), Some(day));
        let next = day.succ_opt().unwrap();
        assert_eq!(due(next.and_time(at(0, 5)), at(23, 45)), Some(day));
        // 予定を過ぎてから起動したら、5 分待ってから追いつく。
        let started = day.and_time(at(9, 0));
        assert_eq!(
            due_day(day.and_time(at(9, 4)), at(3, 0), spread, started),
            None
        );
        assert_eq!(
            due_day(day.and_time(at(9, 5)), at(3, 0), spread, started),
            Some(day)
        );
    }

    #[test]
    fn a_finished_check_is_summed_up_by_what_needs_attention() {
        let run = |source: &str, status: Option<&str>| SourceStatus {
            source: source.into(),
            status: status.map(Into::into),
            processed: 10,
            totals: 10,
            saved: 2,
            errors: 1,
            held: 0,
        };
        let done = run("pixiv", Some("completed"));
        assert_eq!(summary(&[]), None);
        assert_eq!(summary(&[run("pixiv", None)]), None);
        let (event, text) = summary(&[done, run("fanbox", Some("completed"))]).unwrap();
        assert_eq!(event, Event::CheckFinished);
        assert_eq!(text, "20 件を確かめ、4 件を保存しました（失敗 2 件）");
        let (event, text) = summary(&[
            run("pixiv", Some("paused")),
            run("fanbox", Some("auth_required")),
        ])
        .unwrap();
        assert_eq!(event, Event::AuthExpired);
        assert!(text.starts_with("fanbox:"));
        let (event, _) = summary(&[run("pixiv", Some("paused"))]).unwrap();
        assert_eq!(event, Event::CheckFailed);
    }

    #[tokio::test]
    async fn a_finished_check_is_reported_once() {
        let (_root, updates) = fixture();
        let job = job(&updates, "running");
        remember(&updates, &job, true);
        let notifier = Notifier::start(&[], None, Box::new(String::new)).unwrap();
        let reported = || updates.last_run().unwrap().unwrap().reported;
        // 区切った確認は、続きを終えてから知らせる。
        updates.report(&notifier).unwrap();
        assert!(!reported());
        remember(&updates, &job, false);
        updates.report(&notifier).unwrap();
        assert!(reported());
    }

    #[tokio::test]
    async fn works_found_by_a_check_are_introduced_to_every_phone() {
        let (root, updates) = fixture();
        let store = crate::server::store::ServerStore::open(&root.path().join("state.db"));
        let library = updates.host.state.shelf.library().unwrap().id;
        let library = crate::library::protocol::Id::new(library).unwrap();
        let inbox = Arc::new(NoticeInbox::new(Arc::new(store.unwrap()), library));
        let notifier =
            Notifier::start(&[], Some(Arc::clone(&inbox)), Box::new(String::new)).unwrap();
        // 保存した作品が無い確認では、携帯を鳴らさない。
        let none = job(&updates, "completed");
        remember(&updates, &none, false);
        updates.report(&notifier).unwrap();
        assert!(inbox.list(Some("phone"), Some(0)).unwrap().items.is_empty());

        let done = job(&updates, "running");
        let jobs = updates.host.state.jobs();
        let item = jobs.next_update_job_item(&done).unwrap().unwrap();
        jobs.complete_saved_item(item.id, "saved", None, None)
            .unwrap();
        jobs.set_update_job_status(&done, "paused", None).unwrap();
        remember(&updates, &done, false);
        updates.report(&notifier).unwrap();
        // 途中で止まっても、保存できた分は知らせる。止まったことは、頼む許可のある携帯にだけ。
        let told = inbox.list(Some("phone"), Some(0)).unwrap().items;
        assert_eq!(told.len(), 1);
        assert_eq!(
            (told[0].topic.as_str(), told[0].page.as_str()),
            ("works", "work")
        );
        assert_eq!(told[0].text, "『手元の作品』");
        assert_eq!(told[0].source_id.as_deref(), Some("1"));
        let many: Vec<_> = (1..=5)
            .map(|id| Work {
                source: "pixiv".into(),
                source_id: id.to_string(),
            })
            .collect();
        let detail = updates.introduce(&many);
        assert_eq!(detail.text.as_deref(), Some("『手元の作品』 ほか 4 作品"));
        assert_eq!(detail.work, None);
    }
}
