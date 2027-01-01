//! 配信中の棚で、監視している作品・作者・シリーズを取得元ごとの間隔で確かめ、見つけた分を保存する。
//!
//! 新作の確認は決めた時間ごと。改稿の確認は、監視対象の全部を決めた日数で一周するよう毎日少しずつ行う。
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
use crate::commands::job_queue::WaitingItem;
use crate::commands::update_jobs::{self, JobEvents, JobHost, Pace, SaveResult, SaveTrouble};
use crate::library::Library;
use crate::models::{
    AdhocUpdateTarget, StartUpdateJobRequest, UpdateJobItemInput, UpdateJobProgressDelta,
    UpdateJobSnapshot,
};
use crate::AppState;
use chrono::{Local, NaiveDateTime, NaiveTime, TimeZone};
use piep_mobile_api::{
    MobileUpdateCheck, MobileUpdatePlan, MobileUpdateRun, MobileUpdateSchedule,
    MobileUpdateSettings, MobileUpdateSource,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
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

/// 頼まれた確認が、取得元ごとに一回に確かめる数。残りは次の回に回す。
const ASKED_CHECK_LIMIT: usize = 2_000;

/// 控えておく確認の数。1 時間ごとの確認でも数日分になる。
const CHECKS_KEPT: usize = 200;

/// 設定できる間隔と上限の幅。
const MAX_NEW_WORKS_HOURS: u32 = 24 * 30;
const MAX_REVISION_DAYS: u32 = 90;
const MAX_DAILY_SAVES: u32 = 10_000;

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
                ..Schedule::default()
            })
            .ok_or_else(|| "server.toml の updates.time は時:分で指定してください".into())
    }
}

/// 取得元ひとつの間隔と上限。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourcePlan {
    /// 新作を確かめる間隔（時間）。0 なら確かめない。
    pub new_works_hours: u32,
    /// 改稿の確認が監視対象を一周する日数。0 なら確かめない。
    pub revision_days: u32,
    /// 一日に保存する作品の上限。
    pub daily_saves: u32,
}

impl SourcePlan {
    /// FANBOX は閲覧と保存でアカウントを分けられないので、控えめにする。
    fn usual(source: &str) -> Self {
        Self {
            new_works_hours: if source == "pixiv" { 6 } else { 24 },
            revision_days: 7,
            daily_saves: 300,
        }
    }

    pub(crate) fn checked(self) -> Result<Self, String> {
        if self.new_works_hours > MAX_NEW_WORKS_HOURS {
            return Err(format!(
                "新作の確認の間隔は {MAX_NEW_WORKS_HOURS} 時間までです"
            ));
        }
        if self.revision_days > MAX_REVISION_DAYS {
            return Err(format!("改稿の確認の間隔は {MAX_REVISION_DAYS} 日までです"));
        }
        if !(1..=MAX_DAILY_SAVES).contains(&self.daily_saves) {
            return Err(format!(
                "1日の保存上限は 1〜{MAX_DAILY_SAVES} 作品で指定してください"
            ));
        }
        Ok(self)
    }

    /// この種類の確認を始める間隔。改稿は毎日、日数で割った分だけ確かめる。
    fn every(&self, new_works_only: bool) -> Option<chrono::Duration> {
        match (new_works_only, self.new_works_hours, self.revision_days) {
            (true, 0, _) | (false, _, 0) => None,
            (true, hours, _) => Some(chrono::Duration::hours(hours.into())),
            (false, _, _) => Some(chrono::Duration::days(1)),
        }
    }
}

pub(crate) fn parse_time(text: &str) -> Option<NaiveTime> {
    NaiveTime::parse_from_str(text, "%H:%M").ok()
}

/// いつ、どれだけ確かめるか。切っている間も中身は覚えておく。
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Schedule {
    pub enabled: bool,
    pub at: NaiveTime,
    pub pixiv: SourcePlan,
    pub fanbox: SourcePlan,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            enabled: false,
            at: parse_time(DEFAULT_TIME).unwrap_or_default(),
            pixiv: SourcePlan::usual("pixiv"),
            fanbox: SourcePlan::usual("fanbox"),
        }
    }
}

/// 取得元ごとの間隔と上限の控え（`state/update-plan.json`）。
///
/// `server.toml` は知らないキーを断るので、足すと前のバージョンへ戻せなくなる。
#[derive(Debug, Serialize, Deserialize)]
#[serde(default)]
struct Plans {
    pixiv: SourcePlan,
    fanbox: SourcePlan,
}

impl Default for Plans {
    fn default() -> Self {
        Self {
            pixiv: SourcePlan::usual("pixiv"),
            fanbox: SourcePlan::usual("fanbox"),
        }
    }
}

impl Plans {
    /// 控えが無いか、読めなければ既定で始める。
    fn load(path: &Path) -> Self {
        let Ok(bytes) = std::fs::read(path) else {
            return Self::default();
        };
        serde_json::from_slice::<Self>(&bytes)
            .map_err(|error| error.to_string())
            .and_then(|plans| {
                Ok(Self {
                    pixiv: plans.pixiv.checked()?,
                    fanbox: plans.fanbox.checked()?,
                })
            })
            .inspect_err(|error| log::warn!("自動保存の間隔の控えを読めません: {error}"))
            .unwrap_or_default()
    }
}

/// 携帯に渡す履歴の件数。
const PHONE_HISTORY: usize = 40;

/// 画面から届く設定の形。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateSettings {
    pub enabled: bool,
    pub time: String,
    pub pixiv: SourcePlan,
    pub fanbox: SourcePlan,
}

/// 画面と同じ、三桁ごとの区切り。
fn grouped(value: u32) -> String {
    let digits = value.to_string();
    let mut text = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            text.push(',');
        }
        text.push(digit);
    }
    text
}

impl Schedule {
    /// 管理画面の記録に残す一行。何を変えたかが、前の行と比べて分かるようにする。
    /// 間隔の呼び方は画面（`shared/updatePlan.ts`）と同じにする。
    pub(crate) fn summary(&self) -> String {
        let source = |name: &str, plan: &SourcePlan| {
            let new_works = match plan.new_works_hours {
                0 => "新作は確認しない".to_string(),
                24 => "新作1日1回".to_string(),
                hours if hours % 24 == 0 => format!("新作{}日ごと", hours / 24),
                hours => format!("新作{hours}時間ごと"),
            };
            let revisions = match plan.revision_days {
                0 => "改稿は確認しない".to_string(),
                1 => "改稿1日1回".to_string(),
                days => format!("改稿{days}日ごと"),
            };
            format!(
                "{name} {new_works}・{revisions}・上限{}作品",
                grouped(plan.daily_saves)
            )
        };
        format!(
            "{}・{}／{}／{}",
            if self.enabled { "オン" } else { "オフ" },
            self.at.format("%H:%M"),
            source("pixiv", &self.pixiv),
            source("FANBOX", &self.fanbox)
        )
    }

    fn plan(&self, source: &str) -> SourcePlan {
        if source == "pixiv" {
            self.pixiv
        } else {
            self.fanbox
        }
    }
}

/// `now` までに来た、いちばん新しい予定。決めた時刻から `every` ごとに並ぶ。
fn slot(now: NaiveDateTime, at: NaiveTime, every: chrono::Duration) -> NaiveDateTime {
    let origin = chrono::DateTime::UNIX_EPOCH.date_naive().and_time(at);
    let step = every.num_seconds().max(1);
    let passed = (now - origin).num_seconds().div_euclid(step);
    origin + chrono::Duration::seconds(passed * step)
}

/// 前に始めた予定 `last` の次に始める予定。もう来ていればその予定を返す。
///
/// 時刻や間隔を変えた直後に続けて確かめないよう、間隔の半分は空ける。時計が進みすぎていた間に
/// 控えた予定は使わない。残すと、直した後もその時刻まで確認が始まらない。
fn next_slot(
    now: NaiveDateTime,
    at: NaiveTime,
    every: chrono::Duration,
    last: Option<NaiveDateTime>,
) -> NaiveDateTime {
    let last = last.filter(|last| *last - now <= every);
    let mut next = slot(now, at, every);
    while last.is_some_and(|last| next - last < every / 2) {
        next += every;
    }
    next
}

/// 予定を待たずに頼まれて、まだ始めていない確認。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Asked {
    new_works_only: bool,
    /// 確かめる取得元。空なら預かっている全部。
    #[serde(default)]
    sources: Vec<String>,
    /// 監視に関わらず、この相手だけを確かめる。
    #[serde(default)]
    target: Option<AdhocUpdateTarget>,
}

/// 確認の控え。棚の入れ替えでも残るよう、棚の外に置く。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Record {
    /// いちばん新しい回。
    run: Option<LastRun>,
    /// 始めた確認。古い順。
    checks: Vec<Check>,
    /// 改稿の確認が次に始める所。取得元ごと。
    cursors: BTreeMap<String, Cursor>,
    /// 新作だけの確認が次に始める所。相手の並びが違うので、改稿の確認とは分ける。
    new_works_cursors: BTreeMap<String, Cursor>,
    /// 最後に始めた予定。取得元ごと。
    clocks: BTreeMap<String, Clock>,
}

/// 一回にまとめて知らせる確認。取得元と種類ごとに一つの仕事に分け、順に動かす。
/// 片方の取得元が応えなくても、もう片方は続けられる。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LastRun {
    /// UNIX 時刻のミリ秒。この回の確認を見分ける番号も兼ねる。
    started_at: i64,
    /// 予定を待たずに頼まれて始めた。
    asked: bool,
    new_works_only: bool,
    /// 頼まれた確認で、まだ始めていない取得元。
    remaining: Vec<String>,
    /// 頼まれた確認で、一つに絞った相手。
    #[serde(default)]
    target: Option<AdhocUpdateTarget>,
    /// サーバーの停止で区切った。次の起動で続ける。
    interrupted: bool,
    /// 終わったことを知らせた。
    reported: bool,
}

/// 取得元ひとつの、新作か改稿の一回の確認。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Check {
    /// 属する回の `started_at`。
    run: i64,
    started_at: i64,
    source: String,
    new_works_only: bool,
    /// 一つに絞った相手の名前。
    target: Option<String>,
    /// 確かめる相手が無ければ無い。
    job: Option<String>,
    /// 最後まで進んだときに、次の回が始める所。
    next: Cursor,
    /// ここまで保存したら、残りを次の回に回す。
    save_limit: u32,
    /// 終わったときの数。棚が入れ替わって仕事の記録が消えても残る。
    counts: Counts,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Counts {
    /// 仕事の状態。確かめる相手が無かったときは無い。
    status: Option<String>,
    processed: i64,
    totals: i64,
    saved: i64,
    errors: i64,
    /// 今の接続では読めないなどで、取りに行くのを見合わせている件数。前の回から続くものも含む。
    held: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Clock {
    new_works: Option<NaiveDateTime>,
    revisions: Option<NaiveDateTime>,
}

impl Clock {
    fn last(&self, new_works_only: bool) -> Option<NaiveDateTime> {
        if new_works_only {
            self.new_works
        } else {
            self.revisions
        }
    }
}

/// 次の回は、控えた相手の後ろから始めて一周する。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Cursor {
    /// 確かめる作品・作者・シリーズ。
    checks: Option<String>,
    /// 前に見つけたまま保存していない候補。
    candidates: Option<String>,
}

/// 続きの位置に残す項目の名前。
fn waiting_key(item: &WaitingItem) -> String {
    item_key(
        &item.item_type,
        item.target_type.as_deref(),
        item.source_id.as_deref(),
    )
}

impl Record {
    fn cursors(&mut self, new_works_only: bool) -> &mut BTreeMap<String, Cursor> {
        if new_works_only {
            &mut self.new_works_cursors
        } else {
            &mut self.cursors
        }
    }

    /// いちばん新しい回の確認。始めた順。
    fn run_checks(&self) -> &[Check] {
        let Some(run) = &self.run else { return &[] };
        let first = self
            .checks
            .iter()
            .rposition(|check| check.run != run.started_at)
            .map_or(0, |at| at + 1);
        &self.checks[first..]
    }

    /// いちばん新しく始めた仕事。前のものは、次を始める前に終わっている。
    fn current(&self) -> Option<&str> {
        self.run_checks().last()?.job.as_deref()
    }

    fn running(&self) -> bool {
        self.current().is_some_and(update_jobs::is_running)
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

/// 一つの取得元の分を、`after` の後ろから選ぶ。`limit` は確かめる相手の数から、今回の数を決める。
///最後まで進んだときの次の始まりも返す。
///
/// いつも先頭から始めると、一回で終わらないときに後ろの作品がずっと確かめられない。
/// 仕事の記録は棚の入れ替えで消えるので、確かめた時刻ではなく、どこまで進んだかで続きを決める。
fn portion(
    items: Vec<UpdateJobItemInput>,
    source: &str,
    after: &Cursor,
    limit: impl FnOnce(usize) -> usize,
) -> (Vec<UpdateJobItemInput>, Cursor) {
    let (mut candidates, mut checks): (Vec<_>, Vec<_>) = items
        .into_iter()
        .filter(|item| item.source.as_deref() == Some(source))
        .partition(|item| item.item_type == "candidate");
    turn(&mut checks, after.checks.as_deref());
    turn(&mut candidates, after.candidates.as_deref());
    let limit = limit(checks.len());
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
    /// 頼まれた確認か定期の確認が、待っているか動いている。
    checking: bool,
    sources: Vec<SourceState>,
}

/// 取得元ひとつの予定と、いちばん新しい確認。時刻は UNIX 時刻のミリ秒。
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceState {
    source: &'static str,
    /// 接続を預かっているか。
    connected: bool,
    /// 預かっている接続の期限が切れている。渡し直すまで確かめられない。
    expired: bool,
    #[serde(flatten)]
    plan: SourcePlan,
    saved_today: i64,
    /// 次に始めるころ。始めないときは無い。
    next_new_works: Option<i64>,
    next_revisions: Option<i64>,
    last_new_works: Option<CheckState>,
    last_revisions: Option<CheckState>,
}

/// 確認ひとつの結果。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CheckState {
    /// 保存した作品を聞くときの名前。
    id: Option<String>,
    source: String,
    new_works_only: bool,
    started_at: i64,
    #[serde(flatten)]
    counts: Counts,
}

/// 確認で保存した作品。
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedWork {
    source: String,
    source_id: String,
    title: String,
    author: Option<String>,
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

/// 監視している相手の全部か、頼まれた一つの相手を確かめ、見つけた分を保存する依頼。
fn check_request(
    new_works_only: bool,
    target: Option<&AdhocUpdateTarget>,
) -> StartUpdateJobRequest {
    StartUpdateJobRequest {
        scope: target
            .map_or("all", |target| target.target_type.as_str())
            .into(),
        mode: "auto_save".into(),
        work_ids: None,
        target_ids: None,
        watch_saved: Some(false),
        new_works_only: Some(new_works_only),
        adhoc_targets: target.map(|target| vec![target.clone()]),
    }
}

/// この PC の時刻を UNIX 時刻のミリ秒にする。夏時間で無い時刻は、少し後の時刻にする。
fn millis(at: NaiveDateTime) -> i64 {
    [0, 1, 2]
        .into_iter()
        .find_map(|hours| {
            Local
                .from_local_datetime(&(at + chrono::Duration::hours(hours)))
                .earliest()
        })
        .map_or(0, |at| at.timestamp_millis())
}

impl Schedule {
    /// 予定の確認を次に始めるころ。始めないときは無い。
    fn next_start(
        &self,
        record: &Record,
        source: &str,
        new_works_only: bool,
        saved_today: i64,
        now: NaiveDateTime,
    ) -> Option<i64> {
        let plan = self.plan(source);
        let every = self.enabled.then(|| plan.every(new_works_only)).flatten()?;
        let last = record
            .clocks
            .get(source)
            .and_then(|clock| clock.last(new_works_only));
        let mut next = next_slot(now, self.at, every, last);
        // 今日の上限に達していれば、日が変わるまで始めない。
        if saved_today >= plan.daily_saves.into() && next.date() <= now.date() {
            next = (now.date() + chrono::Days::new(1)).and_time(NaiveTime::MIN);
        }
        Some(millis(next))
    }
}

pub(crate) fn updates_status(updates: Option<&ScheduledUpdates>, vault: &Vault) -> UpdatesStatus {
    let schedule = updates.map(ScheduledUpdates::schedule).unwrap_or_default();
    let record = updates
        .and_then(|updates| {
            updates
                .record()
                .inspect_err(|error| log::warn!("{error}"))
                .ok()
        })
        .unwrap_or_default();
    let connected = held_sources(vault);
    let now = Local::now().naive_local();
    let sources = SOURCES
        .into_iter()
        .map(|source| {
            let plan = schedule.plan(source);
            let connected = connected.contains(&source);
            let saved_today =
                updates.map_or(0, |updates| updates.saved_on(&record, source, now.date()));
            let next = |new_works_only| {
                connected
                    .then(|| schedule.next_start(&record, source, new_works_only, saved_today, now))
                    .flatten()
            };
            let last = |new_works_only| {
                let check = record.checks.iter().rfind(|check| {
                    check.source == source && check.new_works_only == new_works_only
                })?;
                updates.map(|updates| updates.check_state(check))
            };
            SourceState {
                source,
                connected,
                expired: connected
                    && updates.is_some_and(|updates| updates.expired(&record, source)),
                plan,
                saved_today,
                next_new_works: next(true),
                next_revisions: next(false),
                last_new_works: last(true),
                last_revisions: last(false),
            }
        })
        .collect();
    UpdatesStatus {
        available: updates.is_some(),
        enabled: schedule.enabled,
        time: schedule.at.format("%H:%M").to_string(),
        checking: updates.is_some_and(|updates| updates.checking(&record).unwrap_or(false)),
        sources,
    }
}

pub(crate) struct ScheduledUpdates {
    host: JobHost,
    schedule: Mutex<Schedule>,
    plans: PathBuf,
    record: PathBuf,
    asked: PathBuf,
    vault: Arc<Vault>,
    /// 頼まれて保存している最中の仕事。
    saving: Mutex<Option<String>>,
    /// 中止を頼まれたか。記録を書くのは係だけなので、係が見て片付ける。
    canceled: AtomicBool,
    /// 頼まれたことを、次の見回りまで待たせない。
    wake: tokio::sync::Notify,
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
        let plans = state.join("update-plan.json");
        let Plans { pixiv, fanbox } = Plans::load(&plans);
        Self {
            host: JobHost {
                state: Arc::new(AppState::new(shelf, work_root)),
                events: Arc::new(LogEvents),
                pace: Pace::UNATTENDED,
            },
            schedule: Mutex::new(Schedule {
                pixiv,
                fanbox,
                ..schedule
            }),
            plans,
            record: state.join("scheduled-updates.json"),
            asked: state.join("asked-update-check.json"),
            vault,
            saving: Mutex::new(None),
            canceled: AtomicBool::new(false),
            wake: tokio::sync::Notify::new(),
        }
    }

    pub(crate) fn schedule(&self) -> Schedule {
        *self
            .schedule
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    /// 予定を変える。入切と時刻は `server.toml` に、間隔と上限は状態のフォルダーに書き、再起動せずに効かせる。
    pub(crate) fn set_schedule(&self, paths: &ServerPaths, next: Schedule) -> Result<(), String> {
        // 保存と反映を同じ順にする。変更が重なっても、ファイルと動いている側に同じ値が残る。
        let mut schedule = self
            .schedule
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let plans = Plans {
            pixiv: next.pixiv,
            fanbox: next.fanbox,
        };
        let bytes = serde_json::to_vec(&plans).map_err(|error| error.to_string())?;
        write_atomic(&self.plans, &bytes)?;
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

    fn record(&self) -> Result<Record, String> {
        match std::fs::read(&self.record) {
            // 壊れた記録で毎日の確認が止まり続けないよう、無かったものとして始め直す。
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)
                .inspect_err(|error| log::warn!("定期の更新確認の記録を読めません: {error}"))
                .unwrap_or_default()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Record::default()),
            Err(error) => Err(format!("定期の更新確認の記録を読めません: {error}")),
        }
    }

    /// 今の数。棚が入れ替わって仕事の記録が無ければ、控えた数を返す。
    fn counts(&self, check: &Check) -> Counts {
        let job = check
            .job
            .as_deref()
            .and_then(|job| self.host.state.jobs().update_job_snapshot(job).ok());
        job.map_or_else(
            || check.counts.clone(),
            |job| Counts {
                status: Some(job.status),
                processed: job.processed,
                totals: job.totals,
                saved: job.saved_count,
                errors: job.error_count,
                held: job.held_count + job.known_held_count,
            },
        )
    }

    fn check_state(&self, check: &Check) -> CheckState {
        CheckState {
            id: check.job.clone(),
            source: check.source.clone(),
            new_works_only: check.new_works_only,
            started_at: check.started_at,
            counts: self.counts(check),
        }
    }

    /// 接続を渡し直した時刻を控える。それより前の「期限切れ」は、もう今の接続の話ではない。
    pub(crate) fn renewed(&self, source: &str) -> Result<(), String> {
        let at = Local::now().timestamp_millis().to_string();
        write_atomic(&self.renewed_path(source), at.as_bytes())
    }

    fn renewed_path(&self, source: &str) -> PathBuf {
        self.record.with_file_name(format!("{source}-renewed-at"))
    }

    fn expired(&self, record: &Record, source: &str) -> bool {
        let last = record
            .checks
            .iter()
            .rfind(|check| check.source == source && check.job.is_some());
        last.is_some_and(|check| {
            let renewed = std::fs::read_to_string(self.renewed_path(source))
                .ok()
                .and_then(|text| text.trim().parse::<i64>().ok())
                .unwrap_or(0);
            check.started_at > renewed
                && self.counts(check).status.as_deref() == Some("auth_required")
        })
    }

    /// 控えてある確認。新しい順。
    pub(crate) fn checks(&self) -> Result<Vec<CheckState>, String> {
        let record = self.record()?;
        Ok(record
            .checks
            .iter()
            .rev()
            .map(|check| self.check_state(check))
            .collect())
    }

    /// 控えてある確認が保存した作品。棚が入れ替わって仕事の記録が無ければ無い。
    pub(crate) fn check_works(&self, job: &str) -> Result<Option<Vec<SavedWork>>, String> {
        let record = self.record()?;
        let Some(check) = record
            .checks
            .iter()
            .find(|check| check.job.as_deref() == Some(job))
        else {
            return Ok(None);
        };
        if self.host.state.jobs().update_job_status_value(job).is_err() {
            return Ok(None);
        }
        let library = self.host.state.shelf.library()?;
        self.saved_works(std::slice::from_ref(check))?
            .into_iter()
            .map(|work| {
                let card = update_jobs::saved_card(&library, &work.source, &work.source_id)?;
                let (title, author) = card.map_or_else(
                    || (work.source_id.clone(), None),
                    |card| (card.title, Some(card.author_name)),
                );
                Ok(SavedWork {
                    source: work.source,
                    source_id: work.source_id,
                    title,
                    author,
                })
            })
            .collect::<Result<_, String>>()
            .map(Some)
    }

    /// この日に始めた確認が、取得元ごとに保存した数。
    fn saved_on(&self, record: &Record, source: &str, day: chrono::NaiveDate) -> i64 {
        record
            .checks
            .iter()
            .filter(|check| {
                check.source == source
                    && Local
                        .timestamp_millis_opt(check.started_at)
                        .earliest()
                        .is_some_and(|at| at.date_naive() == day)
            })
            .map(|check| self.counts(check).saved)
            .sum()
    }

    /// 頼まれて、まだ始めていない確認。
    fn asked(&self) -> Result<Option<Asked>, String> {
        match std::fs::read(&self.asked) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes).ok()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("頼まれた確認の控えを読めません: {error}")),
        }
    }

    /// 予定を待たずに確かめるよう頼む。待っているか動いている間は、それで足りるので重ねない。
    pub(crate) fn ask(&self, new_works_only: bool, sources: Vec<String>) -> Result<(), String> {
        self.keep_asked(Asked {
            new_works_only,
            sources,
            target: None,
        })
    }

    /// 作者かシリーズ一つの新作を確かめるよう頼む。監視しているかは問わない。
    pub(crate) fn ask_target(&self, target: AdhocUpdateTarget) -> Result<(), String> {
        self.keep_asked(Asked {
            new_works_only: true,
            sources: vec![target.source.clone()],
            target: Some(target),
        })
    }

    fn keep_asked(&self, asked: Asked) -> Result<(), String> {
        if self.checking(&self.record()?)? {
            return Ok(());
        }
        let bytes = serde_json::to_vec(&asked).map_err(|error| error.to_string())?;
        write_atomic(&self.asked, &bytes)?;
        self.wake.notify_one();
        Ok(())
    }

    /// 待っている確認と、動いている確認を中止するよう頼む。予定は変えない。
    pub(crate) fn cancel(&self) {
        self.canceled.store(true, Ordering::Relaxed);
        self.wake.notify_one();
    }

    /// 頼まれた中止を行う。取得中の作品が区切れるまでは、動いている扱いのまま。
    async fn cancel_asked(&self) -> Result<(), String> {
        if !self.canceled.swap(false, Ordering::Relaxed) {
            return Ok(());
        }
        self.forget_asked()?;
        let mut record = self.record()?;
        if let Some(run) = &mut record.run {
            run.remaining.clear();
            run.interrupted = false;
        }
        self.remember(&record)?;
        match record.current().filter(|job| update_jobs::is_running(job)) {
            Some(job) => update_jobs::cancel_job(&self.host, job).await,
            None => Ok(()),
        }
    }

    fn checking(&self, record: &Record) -> Result<bool, String> {
        Ok(self.asked()?.is_some()
            || record
                .run
                .as_ref()
                .is_some_and(|run| run.interrupted || !run.remaining.is_empty())
            || record.running())
    }

    /// 携帯に見せる様子。
    pub(crate) fn phone_status(&self, allowed: bool) -> Result<MobileUpdateCheck, String> {
        let record = self.record()?;
        let schedule = self.schedule();
        let now = Local::now().naive_local();
        let sources = held_sources(&self.vault);
        let schedules: Vec<_> = sources
            .iter()
            .map(|source| {
                let plan = schedule.plan(source);
                let saved_today = self.saved_on(&record, source, now.date());
                let next = |new_works_only| {
                    schedule.next_start(&record, source, new_works_only, saved_today, now)
                };
                MobileUpdateSchedule {
                    plan: MobileUpdatePlan {
                        source: (*source).to_owned(),
                        new_works_hours: plan.new_works_hours,
                        revision_days: plan.revision_days,
                        daily_saves: plan.daily_saves,
                    },
                    saved_today,
                    next_new_works: next(true),
                    next_revisions: next(false),
                }
            })
            .collect();
        let next = schedules
            .iter()
            .flat_map(|item| [item.next_new_works, item.next_revisions])
            .flatten()
            .min();
        Ok(MobileUpdateCheck {
            allowed,
            sources: sources.into_iter().map(str::to_owned).collect(),
            checking: self.checking(&record)?,
            next,
            enabled: schedule.enabled,
            schedules,
            last: record.run.as_ref().map(|run| MobileUpdateRun {
                started_at: run.started_at,
                runs: record
                    .run_checks()
                    .iter()
                    .map(|check| self.phone_check(check))
                    .collect(),
            }),
        })
    }

    fn phone_check(&self, check: &Check) -> MobileUpdateSource {
        let counts = self.counts(check);
        MobileUpdateSource {
            source: check.source.clone(),
            new_works_only: check.new_works_only,
            target: check.target.clone(),
            status: counts.status,
            processed: counts.processed,
            totals: counts.totals,
            saved: counts.saved,
            errors: counts.errors,
            held: counts.held,
        }
    }

    /// 携帯に見せる確認の履歴。新しい順に一つずつ。
    pub(crate) fn phone_history(&self) -> Result<Vec<MobileUpdateRun>, String> {
        let record = self.record()?;
        Ok(record
            .checks
            .iter()
            .rev()
            .take(PHONE_HISTORY)
            .map(|check| MobileUpdateRun {
                started_at: check.started_at,
                runs: vec![self.phone_check(check)],
            })
            .collect())
    }

    /// 携帯から届いた設定を、始める時刻と書かれていない取得元を残して反映する。範囲の外なら `false`。
    pub(crate) fn set_from_phone(
        &self,
        paths: &ServerPaths,
        settings: &MobileUpdateSettings,
    ) -> Result<bool, String> {
        let mut next = self.schedule();
        next.enabled = settings.enabled;
        for plan in &settings.plans {
            let Ok(checked) = (SourcePlan {
                new_works_hours: plan.new_works_hours,
                revision_days: plan.revision_days,
                daily_saves: plan.daily_saves,
            })
            .checked() else {
                return Ok(false);
            };
            match plan.source.as_str() {
                "pixiv" => next.pixiv = checked,
                "fanbox" => next.fanbox = checked,
                _ => return Ok(false),
            }
        }
        self.set_schedule(paths, next)?;
        Ok(true)
    }

    fn remember(&self, record: &Record) -> Result<(), String> {
        let bytes = serde_json::to_vec(record).map_err(|error| error.to_string())?;
        write_atomic(&self.record, &bytes)
    }

    /// 残りの上限に合わせて動かす所。
    fn host_saving(&self, limit: u32) -> JobHost {
        JobHost {
            pace: Pace::UNATTENDED.saving_up_to(limit.into()),
            ..self.host.clone()
        }
    }

    /// 前の起動で途中になった仕事を続ける。棚が入れ替わって仕事の記録が無ければ、次の予定に任せる。
    async fn resume(&self) -> Result<(), String> {
        let mut record = self.record()?;
        let current = record
            .run_checks()
            .last()
            .and_then(|check| Some((check.job.clone()?, check.save_limit)));
        let interrupted = record
            .run
            .as_mut()
            .is_some_and(|run| std::mem::take(&mut run.interrupted));
        // 落ちたときは「途中」と控える間が無い。棚に残った状態からも見分ける。
        let status = current
            .as_ref()
            .and_then(|(job, _)| self.host.state.jobs().update_job_status_value(job).ok());
        let unfinished = match status.as_deref() {
            Some("queued" | "running") => true,
            Some("paused") => interrupted,
            _ => false,
        };
        // 届いた棚に載っていたデスクトップ版の仕事が「実行中」のままだと、新しい仕事を始められない。
        self.host.state.jobs().recover_update_jobs_on_startup()?;
        let Some(run) = &record.run else {
            return Ok(());
        };
        let goes_on = unfinished && (run.asked || self.schedule().enabled);
        let resumed = match current.filter(|_| goes_on) {
            Some((job, limit)) => {
                let host = self.host_saving(limit);
                update_jobs::resume_job(&host, &job, false, self.vault.update_credentials()).await
            }
            None => Ok(()),
        };
        // 続けられなくても「途中」のままにしない。残すと、次に頼まれた確認まで受け付けなくなる。
        if interrupted {
            self.remember(&record)?;
        }
        resumed
    }

    /// 終わった仕事の数と、どこまで進んだかを控える。棚が入れ替わって記録が無ければ、同じ所からやり直す。
    fn settle(&self, record: &mut Record) -> Result<(), String> {
        let Some(at) = record.run_checks().len().checked_sub(1) else {
            return Ok(());
        };
        let at = record.checks.len() - record.run_checks().len() + at;
        let counts = self.counts(&record.checks[at]);
        let last = &mut record.checks[at];
        last.counts = counts;
        let last = last.clone();
        let mut next = last.next;
        if let Some(job) = last.job.as_deref() {
            let jobs = self.host.state.jobs();
            let Ok(status) = jobs.update_job_status_value(job) else {
                return Ok(());
            };
            if matches!(status.as_str(), "paused" | "auth_required" | "canceled") {
                // 止まった相手の次から始める。同じ相手でまた止まっても、その後ろまで届く。
                if let Some(item) = jobs.waiting_item(job)? {
                    let key = waiting_key(&item);
                    if item.item_type == "candidate" {
                        next.candidates = Some(key);
                    } else {
                        next.checks = Some(key);
                    }
                }
            } else if let Some(left) = jobs.left_at_save_limit(job)? {
                // 上限で見送った相手から始める。先頭から見送ったなら、今回と同じ所から始める。
                next.checks = match left.behind {
                    Some(item) => Some(waiting_key(&item)),
                    None => record
                        .cursors(last.new_works_only)
                        .get(&last.source)
                        .and_then(|cursor| cursor.checks.clone()),
                };
            }
        }
        // 一つに絞った確認は全体の並びと関わりがないので、続きの位置に触れない。
        if last.target.is_none() {
            record
                .cursors(last.new_works_only)
                .insert(last.source, next);
        }
        Ok(())
    }

    /// 予定が来ている、いちばん先に始める確認。新作を先に、改稿を後にする。
    fn due(&self, record: &Record, now: NaiveDateTime) -> Option<(String, bool, NaiveDateTime)> {
        let schedule = self.schedule();
        if !schedule.enabled {
            return None;
        }
        let sources = held_sources(&self.vault);
        let today = Local::now().date_naive();
        [true, false].into_iter().find_map(|new_works_only| {
            sources.iter().find_map(|source| {
                let plan = schedule.plan(source);
                let last = record
                    .clocks
                    .get(*source)
                    .and_then(|clock| clock.last(new_works_only));
                let next = next_slot(now, schedule.at, plan.every(new_works_only)?, last);
                let left = self.saved_on(record, source, today) < plan.daily_saves.into();
                (next <= now && left).then(|| ((*source).to_owned(), new_works_only, next))
            })
        })
    }

    /// 頼まれた確認か、`now` までに予定が来た確認で、まだ始めていないものがあれば一つ始める。
    /// 前の仕事が動いていれば待つ。
    async fn advance(&self, now: Option<NaiveDateTime>) -> Result<Progress, String> {
        let mut record = self.record()?;
        if record.running() {
            return Ok(Progress::working(record.run.as_ref()));
        }
        let before = record.clone();
        self.settle(&mut record)?;
        if record != before {
            self.remember(&record)?;
        }
        let started_at = Local::now()
            .timestamp_millis()
            // 番号を兼ねるので、時計が戻っても前の回と重ねない。
            .max(record.run.as_ref().map_or(0, |run| run.started_at + 1));
        let left = record
            .run
            .as_ref()
            .is_some_and(|run| run.asked && !run.remaining.is_empty());
        if let (false, Some(asked)) = (left, self.asked()?) {
            let mut remaining: Vec<_> = held_sources(&self.vault)
                .into_iter()
                .map(str::to_owned)
                .collect();
            if !asked.sources.is_empty() {
                remaining.retain(|source| asked.sources.contains(source));
            }
            if remaining.is_empty() {
                log::warn!("取得元の接続を預かっていないため、頼まれた更新確認を行えません");
            }
            record.run = Some(LastRun {
                started_at,
                asked: true,
                new_works_only: asked.new_works_only,
                remaining,
                target: asked.target,
                interrupted: false,
                reported: false,
            });
        }
        let asked = record
            .run
            .as_ref()
            .filter(|run| run.asked)
            .and_then(|run| Some((run.remaining.first()?.clone(), run.new_works_only)));
        let (source, new_works_only, planned) = match (asked, now) {
            (Some((source, new_works_only)), _) => (source, new_works_only, None),
            (None, Some(now)) => match self.due(&record, now) {
                Some((source, new_works_only, at)) => (source, new_works_only, Some(at)),
                None => return self.rest(&record),
            },
            (None, None) => return self.rest(&record),
        };
        // 続けて始まる定期の確認は一回にまとめ、終わりを一度に知らせる。
        if planned.is_some()
            && record
                .run
                .as_ref()
                .is_none_or(|run| run.asked || run.reported)
        {
            record.run = Some(LastRun {
                started_at,
                asked: false,
                new_works_only,
                remaining: Vec::new(),
                target: None,
                interrupted: false,
                reported: false,
            });
        }
        let target = record
            .run
            .as_ref()
            .filter(|_| planned.is_none())
            .and_then(|run| run.target.clone());
        let plan = self.schedule().plan(&source);
        let today = Local::now().date_naive();
        // 頼まれた確認は人が待っているので、一日の上限とは別に数える。
        let save_limit = match planned {
            Some(_) => {
                let saved = self.saved_on(&record, &source, today);
                u32::try_from(i64::from(plan.daily_saves) - saved).unwrap_or(0)
            }
            None => plan.daily_saves,
        };
        let after = match target {
            Some(_) => Cursor::default(),
            None => record
                .cursors(new_works_only)
                .get(&source)
                .cloned()
                .unwrap_or_default(),
        };
        let mut next = Cursor::default();
        let started = update_jobs::start_check(
            &self.host_saving(save_limit),
            check_request(new_works_only, target.as_ref()),
            self.vault.update_credentials(),
            |items| {
                let limit = |all: usize| match (planned, new_works_only) {
                    (Some(_), true) => all,
                    (Some(_), false) => all.div_ceil(plan.revision_days.max(1) as usize),
                    (None, _) => ASKED_CHECK_LIMIT,
                };
                let (items, cursor) = portion(items, &source, &after, limit);
                next = cursor;
                items
            },
        )
        .await?;
        if let Some(at) = planned {
            let clock = record.clocks.entry(source.clone()).or_default();
            if new_works_only {
                clock.new_works = Some(at);
            } else {
                clock.revisions = Some(at);
            }
        }
        if let Some(run) = &mut record.run {
            run.remaining.retain(|left| *left != source);
            run.interrupted = false;
            let run = run.started_at;
            record.checks.push(Check {
                run,
                started_at,
                source,
                new_works_only,
                target: target.map(|target| target.display_name),
                job: started.map(|snapshot| snapshot.job_id),
                next,
                save_limit,
                counts: Counts::default(),
            });
        }
        let old = record.checks.len().saturating_sub(CHECKS_KEPT);
        record.checks.drain(..old);
        self.remember(&record)?;
        self.forget_asked()?;
        Ok(Progress::working(record.run.as_ref()))
    }

    /// 始める確認が無い。頼まれたのに確かめる取得元が無かった回も控えておく。
    fn rest(&self, record: &Record) -> Result<Progress, String> {
        if self.asked()?.is_some() {
            self.remember(record)?;
            self.forget_asked()?;
        }
        Ok(Progress::Idle)
    }

    /// 全部の取得元を終えた確認の結果を、一度だけ知らせる。
    fn report(&self, notifier: &Notifier) -> Result<(), String> {
        let mut record = self.record()?;
        if record.running() {
            return Ok(());
        }
        let Some(run) = &mut record.run else {
            return Ok(());
        };
        if run.reported || run.interrupted || !run.remaining.is_empty() {
            return Ok(());
        }
        run.reported = true;
        // 携帯の「自動保存」に出る、同じ確認の時刻で知らせる。
        let started_at = run.started_at;
        self.remember(&record)?;
        let checks = record.run_checks();
        let saved = self.saved_works(checks)?;
        let results: Vec<_> = checks.iter().map(|check| self.check_state(check)).collect();
        if let Some((event, text)) = summary(&results) {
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
    fn saved_works(&self, checks: &[Check]) -> Result<Vec<Work>, String> {
        let mut saved = Vec::new();
        for job in checks.iter().filter_map(|check| check.job.as_deref()) {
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
        let mut record = self.record()?;
        let Some(job) = record.current().map(str::to_owned) else {
            return Ok(false);
        };
        if !update_jobs::is_running(&job) {
            return Ok(false);
        }
        // 控えてから止める。逆だと、間で落ちたときに人が止めた仕事と見分けられない。
        if let Some(run) = &mut record.run {
            run.interrupted = true;
        }
        self.remember(&record)?;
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
fn summary(checks: &[CheckState]) -> Option<(Event, String)> {
    let names = |wanted: &[&str]| {
        let mut names: Vec<&str> = checks
            .iter()
            .filter(|check| {
                check
                    .counts
                    .status
                    .as_deref()
                    .is_some_and(|status| wanted.contains(&status))
            })
            .map(|check| check.source.as_str())
            .collect();
        names.sort_unstable();
        names.dedup();
        names
            .into_iter()
            .map(source_name)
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
        let text = format!("{stopped}: 次の確認で、続きから確かめます");
        return Some((Event::CheckFailed, text));
    }
    let sum =
        |count: fn(&Counts) -> i64| checks.iter().map(|check| count(&check.counts)).sum::<i64>();
    checks
        .iter()
        .any(|check| check.counts.status.is_some())
        .then(|| {
            (
                Event::CheckFinished,
                format!(
                    "{} 件を確かめ、{} 件を保存しました（失敗 {} 件）",
                    sum(|counts| counts.processed),
                    sum(|counts| counts.saved),
                    sum(|counts| counts.errors)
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
    fn working(run: Option<&LastRun>) -> Self {
        if run.is_some_and(|run| run.asked) {
            Self::Asked
        } else {
            Self::Scheduled
        }
    }
}

/// 予定を見る時刻。起動の直後は、落ち着くまで始めない。
///
/// ずらした分だけ時計を戻して見るので、予定はどれも同じだけ遅れて始まる。
fn clock(
    now: NaiveDateTime,
    spread: chrono::Duration,
    started: NaiveDateTime,
) -> Option<NaiveDateTime> {
    (now >= started + CATCH_UP_DELAY).then(|| now - spread)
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
            _ = updates.wake.notified() => {}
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
        if let Err(error) = updates.cancel_asked().await {
            log::error!("更新確認を中止できません: {error}");
        }
        if retry_at.is_some_and(|retry| tokio::time::Instant::now() < retry) {
            continue;
        }
        let now = clock(Local::now().naive_local(), spread, started);
        retry_at = None;
        progress = updates.advance(now).await.unwrap_or_else(|error| {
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
    use chrono::NaiveDate;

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
        let started_at = Local::now().timestamp_millis();
        updates
            .remember(&Record {
                run: Some(LastRun {
                    started_at,
                    asked: false,
                    new_works_only: false,
                    remaining: vec![],
                    target: None,
                    interrupted,
                    reported: false,
                }),
                checks: vec![Check {
                    run: started_at,
                    started_at,
                    source: "pixiv".into(),
                    job: Some(job.into()),
                    save_limit: 300,
                    ..Check::default()
                }],
                ..Record::default()
            })
            .unwrap();
    }

    fn at(day: u32, hour: u32, minute: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, 12, day)
            .unwrap()
            .and_hms_opt(hour, minute, 0)
            .unwrap()
    }

    fn connect(updates: &ScheduledUpdates) {
        let account = crate::auth::saved::PixivAccount {
            refresh_token: "token".into(),
            web_session: None,
            user_name: "利用者".into(),
        };
        updates.vault.add_pixiv("1", &account).unwrap();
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
        let counts = updates.checks().unwrap().remove(0).counts;
        assert_eq!(counts.status.as_deref(), Some("completed"));
        assert_eq!((counts.processed, counts.totals), (1, 1));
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
        assert!(!updates.record().unwrap().run.unwrap().interrupted);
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
        updates.ask(false, vec![]).unwrap();
        assert!(updates.asked().unwrap().is_some());
    }

    #[tokio::test]
    async fn a_record_from_a_replaced_shelf_is_left_to_the_next_schedule() {
        let (_root, updates) = fixture();
        remember(&updates, &LibraryId::now_v7().to_string(), true);
        updates.resume().await.unwrap();
    }

    #[test]
    fn slots_follow_the_start_time_at_each_interval() {
        let three = parse_time("03:00").unwrap();
        let six = chrono::Duration::hours(6);
        let day = chrono::Duration::days(1);
        assert_eq!(slot(at(23, 10, 0), three, six), at(23, 9, 0));
        assert_eq!(slot(at(23, 2, 59), three, six), at(22, 21, 0));
        assert_eq!(slot(at(23, 2, 59), three, day), at(22, 3, 0));
        // 済んだ予定は繰り返さず、過ぎた予定は溜めない。
        let last = Some(at(23, 9, 0));
        assert_eq!(next_slot(at(23, 10, 0), three, six, last), at(23, 15, 0));
        assert_eq!(next_slot(at(25, 10, 0), three, six, last), at(25, 9, 0));
        assert_eq!(next_slot(at(23, 10, 0), three, day, None), at(23, 3, 0));
        // 時計が進みすぎていた間の控えは、直した後の確認を止めない。
        let ahead = Some(at(30, 3, 0));
        assert_eq!(next_slot(at(23, 10, 0), three, six, ahead), at(23, 9, 0));
        // 時刻だけを変えても、その日のうちにもう一度は確かめない。
        let four = parse_time("04:00").unwrap();
        let last = Some(at(23, 3, 0));
        assert_eq!(next_slot(at(23, 10, 0), four, day, last), at(24, 4, 0));
        // 間隔を縮めたら、次の予定から従う。
        assert_eq!(next_slot(at(23, 10, 0), three, six, last), at(23, 9, 0));
    }

    #[tokio::test]
    async fn new_works_and_revisions_are_checked_at_their_own_intervals() {
        let (_root, updates) = fixture();
        // 接続を預かっていなければ、始める確認が無い。
        let now = at(23, 10, 0);
        assert_eq!(updates.advance(Some(now)).await.unwrap(), Progress::Idle);
        assert_eq!(updates.record().unwrap(), Record::default());

        connect(&updates);
        // 監視している相手が居ないので、仕事は作らずに控えだけが残る。
        for _ in 0..2 {
            let ran = updates.advance(Some(now)).await.unwrap();
            assert_eq!(ran, Progress::Scheduled);
        }
        assert_eq!(updates.advance(Some(now)).await.unwrap(), Progress::Idle);
        let record = updates.record().unwrap();
        let kinds = |record: &Record| {
            let checks = record.run_checks().iter();
            checks.map(|check| check.new_works_only).collect::<Vec<_>>()
        };
        // 同じころに始まる確認は、一回にまとめる。
        assert_eq!(kinds(&record), [true, false]);
        assert_eq!(record.clocks["pixiv"].new_works, Some(at(23, 9, 0)));
        assert_eq!(record.clocks["pixiv"].revisions, Some(at(23, 3, 0)));
        updates
            .report(&Notifier::start(&[], None, Box::new(String::new)).unwrap())
            .unwrap();

        // 次の予定では、新作だけを新しい回として確かめる。
        let later = at(23, 15, 5);
        updates.advance(Some(later)).await.unwrap();
        assert_eq!(updates.advance(Some(later)).await.unwrap(), Progress::Idle);
        let record = updates.record().unwrap();
        assert_eq!(kinds(&record), [true]);
        assert_eq!(record.checks.len(), 3);

        let status = updates_status(Some(&updates), &updates.vault);
        assert_eq!((status.enabled, status.time.as_str()), (true, "03:00"));
        let [pixiv, fanbox] = &status.sources[..] else {
            panic!("{status:?}")
        };
        assert!(pixiv.connected && pixiv.next_new_works.is_some());
        assert_eq!(pixiv.plan, SourcePlan::usual("pixiv"));
        assert!(pixiv.last_new_works.is_some() && pixiv.last_revisions.is_some());
        assert!(!fanbox.connected && fanbox.next_new_works.is_none());
        assert_eq!(fanbox.plan.new_works_hours, 24);
    }

    #[tokio::test]
    async fn a_source_waits_for_tomorrow_once_it_saved_enough_and_zero_means_never() {
        let (_root, updates) = fixture();
        connect(&updates);
        let mut record = Record::default();
        record.checks.push(Check {
            started_at: Local::now().timestamp_millis(),
            source: "pixiv".into(),
            counts: Counts {
                saved: 300,
                ..Counts::default()
            },
            ..Check::default()
        });
        updates.remember(&record).unwrap();
        let now = Local::now().naive_local();
        assert_eq!(updates.advance(Some(now)).await.unwrap(), Progress::Idle);
        let status = updates_status(Some(&updates), &updates.vault);
        assert_eq!(status.sources[0].saved_today, 300);
        let next = status.sources[0].next_new_works.unwrap();
        let tomorrow = now.date().succ_opt().unwrap().and_time(NaiveTime::MIN);
        assert!(next >= millis(tomorrow));

        updates.schedule.lock().unwrap().pixiv = SourcePlan {
            new_works_hours: 0,
            revision_days: 0,
            daily_saves: 1_000,
        };
        assert_eq!(updates.advance(Some(now)).await.unwrap(), Progress::Idle);
        let status = updates_status(Some(&updates), &updates.vault);
        assert_eq!(status.sources[0].next_new_works, None);
        assert_eq!(status.sources[0].next_revisions, None);
    }

    #[test]
    fn an_expired_connection_is_forgotten_once_it_is_handed_over_again() {
        let (_root, updates) = fixture();
        let own = job(&updates, "auth_required");
        remember(&updates, &own, false);
        let expired = || updates_status(Some(&updates), &updates.vault).sources[0].expired;
        // 接続を消したあとは、期限の話をしない。
        assert!(!expired());
        connect(&updates);
        assert!(expired());
        std::thread::sleep(Duration::from_millis(2));
        updates.renewed("pixiv").unwrap();
        assert!(!expired());
    }

    #[tokio::test]
    async fn an_asked_check_runs_once_without_the_schedule() {
        let (root, updates) = fixture();
        connect(&updates);
        // 前の全部の確認が途中で止まった所。新作だけの確認は、続きの位置を動かさない。
        let own = job(&updates, "paused");
        remember(&updates, &own, false);
        updates.advance(None).await.unwrap();
        let cursors = updates.record().unwrap().cursors;
        assert!(cursors["pixiv"].candidates.is_some());

        updates.ask(true, vec!["pixiv".into()]).unwrap();
        assert!(updates.phone_status(true).unwrap().checking);
        // 待っている間に頼み直しても、内容を差し替えない。
        updates.ask(false, vec![]).unwrap();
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
        assert!(last.started_at > 0);
        assert_eq!(last.runs.len(), 1);
        assert!(last.runs[0].new_works_only);
        let record = updates.record().unwrap();
        assert_eq!(record.cursors, cursors);
        // 頼まれた確認は、定期の確認の代わりにしない。
        assert!(record.clocks.is_empty());
        updates.schedule.lock().unwrap().enabled = true;
        let ran = updates.advance(Some(at(24, 10, 0))).await.unwrap();
        assert_eq!(ran, Progress::Scheduled);
        // 渡していない取得元だけを頼まれたら、何も始めずに控えを片付ける。
        updates.ask(true, vec!["fanbox".into()]).unwrap();
        assert_eq!(updates.advance(None).await.unwrap(), Progress::Idle);
        assert!(!updates.phone_status(true).unwrap().checking);
    }

    #[tokio::test]
    async fn one_author_can_be_asked_for_and_is_all_that_is_checked() {
        let (_root, updates) = fixture();
        connect(&updates);
        let author = AdhocUpdateTarget {
            target_type: "author".into(),
            source: "pixiv".into(),
            source_key: "7".into(),
            display_name: "作者".into(),
        };
        let request = check_request(true, Some(&author));
        assert_eq!(
            (request.scope.as_str(), request.new_works_only),
            ("author", Some(true))
        );
        assert_eq!(request.adhoc_targets, Some(vec![author.clone()]));

        updates.ask_target(author.clone()).unwrap();
        assert!(updates.phone_status(true).unwrap().checking);
        let asked = updates.asked().unwrap().unwrap();
        assert_eq!(
            (asked.sources, asked.target),
            (vec!["pixiv".into()], Some(author))
        );

        // 接続を預かっていない取得元の相手なら、取得元へ行かずに終わる。
        updates.cancel();
        updates.cancel_asked().await.unwrap();
        updates
            .ask_target(AdhocUpdateTarget {
                target_type: "author".into(),
                source: "fanbox".into(),
                source_key: "7".into(),
                display_name: "作者".into(),
            })
            .unwrap();
        assert_eq!(updates.advance(None).await.unwrap(), Progress::Idle);
        let status = updates.phone_status(true).unwrap();
        assert!(!status.checking);
        assert!(status.last.unwrap().runs.is_empty());
    }

    #[tokio::test]
    async fn canceling_drops_what_waits_and_keeps_the_schedule() {
        let (_root, updates) = fixture();
        connect(&updates);
        updates.cancel_asked().await.unwrap();
        updates.ask(true, vec!["pixiv".into()]).unwrap();
        updates.cancel();
        updates.cancel_asked().await.unwrap();
        assert!(!updates.phone_status(true).unwrap().checking);
        assert!(updates.schedule().enabled);

        // 残りの取得元も始めない。
        let own = job(&updates, "completed");
        remember(&updates, &own, true);
        let mut record = updates.record().unwrap();
        record.run.as_mut().unwrap().remaining = vec!["fanbox".into()];
        updates.remember(&record).unwrap();
        assert!(updates.phone_status(true).unwrap().checking);
        updates.cancel();
        updates.cancel_asked().await.unwrap();
        assert!(!updates.phone_status(true).unwrap().checking);

        // 中止した確認は、手を付けていない所を次に回す。
        let own = job(&updates, "canceled");
        remember(&updates, &own, false);
        let mut record = updates.record().unwrap();
        updates.settle(&mut record).unwrap();
        assert!(record.cursors["pixiv"].candidates.is_some());
    }

    #[tokio::test]
    async fn an_asked_check_cut_by_a_restart_continues_with_the_schedule_off() {
        let (_root, updates) = fixture();
        *updates.schedule.lock().unwrap() = Schedule::default();
        let own = job(&updates, "paused");
        remember(&updates, &own, true);
        let mut record = updates.record().unwrap();
        record.run.as_mut().unwrap().asked = true;
        updates.remember(&record).unwrap();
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
        let (first, cursor) = portion(all(), "pixiv", &Cursor::default(), |_| 2);
        assert_eq!(ids(&first), "000,001,007");
        let (second, cursor) = portion(all(), "pixiv", &cursor, |_| 2);
        assert_eq!(ids(&second), "002,003,007");
        let (third, _) = portion(all(), "pixiv", &cursor, |_| 2);
        assert_eq!(ids(&third), "004,000,007");
        // 途中で止まった次の回は、一回で足りる数でも続きから一周する。
        let stopped = Cursor {
            checks: Some("work::003".into()),
            ..Default::default()
        };
        let (whole, cursor) = portion(all(), "pixiv", &stopped, |all| all + 1);
        assert_eq!(ids(&whole), "004,000,001,002,003,007");
        assert_eq!(cursor, Cursor::default());
    }

    #[tokio::test]
    async fn a_run_that_stopped_partway_continues_behind_the_item_it_stopped_at() {
        let (_root, updates) = fixture();
        let cursor = || updates.record().unwrap().cursors["pixiv"].clone();
        let own = job(&updates, "paused");
        remember(&updates, &own, false);
        updates.advance(None).await.unwrap();
        assert_eq!(cursor().candidates.as_deref(), Some("candidate:work:1"));
        assert_eq!(cursor().checks, None);
        // 最後まで進んだら、続きは無い。
        let jobs = updates.host.state.jobs();
        jobs.set_update_job_status(&own, "completed", None).unwrap();
        updates.advance(None).await.unwrap();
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

    /// 作品 `a`〜`e` を確かめ、`done` 件を終えた所で保存の上限に達した仕事。
    fn limited(updates: &ScheduledUpdates, done: usize) -> String {
        let id = LibraryId::now_v7().to_string();
        let jobs = updates.host.state.jobs();
        let request = StartUpdateJobRequest {
            scope: "all".into(),
            mode: "detect".into(),
            work_ids: None,
            target_ids: None,
            watch_saved: None,
            new_works_only: None,
            adhoc_targets: None,
        };
        let items: Vec<_> = ["a", "b", "c", "d", "e"]
            .map(|key| UpdateJobItemInput {
                item_type: "work".into(),
                source: Some("pixiv".into()),
                source_id: Some(key.into()),
                target_type: None,
                title: key.into(),
                payload_json: "{}".into(),
                status: "queued".into(),
            })
            .into();
        jobs.create_update_job(&id, &request, &items).unwrap();
        jobs.set_update_job_status(&id, "running", None).unwrap();
        for _ in 0..done {
            let item = jobs.next_update_job_item(&id).unwrap().unwrap();
            jobs.complete_update_job_item(item.id, "done", None)
                .unwrap();
        }
        assert_eq!(jobs.close_at_save_limit(&id, 0).unwrap(), 5 - done);
        jobs.set_update_job_status(&id, "completed", None).unwrap();
        id
    }

    #[tokio::test]
    async fn works_left_at_the_save_limit_come_first_in_the_next_run() {
        let (_root, updates) = fixture();
        let own = limited(&updates, 2);
        remember(&updates, &own, false);
        let mut record = updates.record().unwrap();
        // 最後まで進んでいれば、次は `e` の後ろから始めるはずだった。
        record.checks[0].next.checks = Some("work::e".into());
        updates.settle(&mut record).unwrap();
        assert_eq!(record.cursors["pixiv"].checks.as_deref(), Some("work::b"));

        // 一つも確かめられなかった回は、同じ所からやり直す。
        let own = limited(&updates, 0);
        record.checks[0].job = Some(own);
        updates.settle(&mut record).unwrap();
        assert_eq!(record.cursors["pixiv"].checks.as_deref(), Some("work::b"));
    }

    #[tokio::test]
    async fn a_new_works_run_that_keeps_stopping_still_reaches_the_targets_behind() {
        let (_root, updates) = fixture();
        let own = job(&updates, "paused");
        remember(&updates, &own, false);
        let mut record = updates.record().unwrap();
        record.checks[0].new_works_only = true;
        updates.settle(&mut record).unwrap();
        let cursor = &record.new_works_cursors["pixiv"];
        assert_eq!(cursor.candidates.as_deref(), Some("candidate:work:1"));
        // 改稿の確認の続きの位置には触れない。
        assert!(record.cursors.is_empty());
    }

    #[tokio::test]
    async fn turning_the_schedule_off_keeps_its_time_and_other_settings() {
        let (root, updates) = fixture();
        let paths = ServerPaths::new(root.path()).unwrap();
        std::fs::write(paths.config(), "# 残す注記\npublic_url = \"\"\n").unwrap();
        let next = Schedule {
            enabled: false,
            at: parse_time("05:30").unwrap(),
            pixiv: SourcePlan {
                new_works_hours: 5,
                revision_days: 0,
                daily_saves: 40,
            },
            ..Schedule::default()
        };
        updates.set_schedule(&paths, next).unwrap();
        let text = std::fs::read_to_string(paths.config()).unwrap();
        assert!(text.contains("# 残す注記"), "{text}");
        // 前のバージョンが知らないキーは書かない。
        assert!(!text.contains("pixiv"), "{text}");
        let config = super::super::load_config(&paths).unwrap().updates.unwrap();
        let reopen = || {
            let library = updates.host.state.shelf.library().unwrap();
            let vault = Arc::clone(&updates.vault);
            let schedule = config.schedule().unwrap();
            ScheduledUpdates::new(library, root.path(), root.path(), schedule, vault).schedule()
        };
        assert_eq!(reopen(), next);
        assert_eq!(updates.schedule(), next);
        // 幅を外れた控えは使わない。
        let broken = r#"{"pixiv":{"newWorksHours":6,"revisionDays":7,"dailySaves":0}}"#;
        std::fs::write(root.path().join("update-plan.json"), broken).unwrap();
        assert_eq!(reopen().pixiv, SourcePlan::usual("pixiv"));
        // 切っている間は、途中の仕事も続けない。
        let own = job(&updates, "paused");
        remember(&updates, &own, true);
        updates.resume().await.unwrap();
        assert_eq!(status(&updates, &own), "paused");
    }

    #[test]
    fn checks_start_a_little_late_and_not_right_after_the_server_starts() {
        let spread = chrono::Duration::minutes(20);
        let started = at(23, 9, 0);
        assert_eq!(clock(at(23, 9, 4), spread, started), None);
        assert_eq!(clock(at(23, 9, 5), spread, started), Some(at(23, 8, 45)));
    }

    #[test]
    fn a_finished_check_is_summed_up_by_what_needs_attention() {
        let run = |source: &str, status: Option<&str>| CheckState {
            id: None,
            source: source.into(),
            new_works_only: true,
            started_at: 0,
            counts: Counts {
                status: status.map(Into::into),
                processed: 10,
                totals: 10,
                saved: 2,
                errors: 1,
                held: 0,
            },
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
        assert!(text.starts_with("FANBOX:"));
        let (event, _) = summary(&[run("pixiv", Some("paused"))]).unwrap();
        assert_eq!(event, Event::CheckFailed);
    }

    #[tokio::test]
    async fn a_finished_check_is_reported_once() {
        let (_root, updates) = fixture();
        let job = job(&updates, "running");
        remember(&updates, &job, true);
        let notifier = Notifier::start(&[], None, Box::new(String::new)).unwrap();
        let reported = || updates.record().unwrap().run.unwrap().reported;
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
        let works = updates.check_works(&done).unwrap().unwrap();
        assert_eq!((works.len(), works[0].title.as_str()), (1, "手元の作品"));
        assert!(updates.check_works(&none).unwrap().is_none());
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

    #[test]
    fn the_record_line_tells_what_was_changed() {
        let mut schedule = Schedule::default();
        let before = schedule.summary();
        assert!(before.starts_with("オフ・03:00／pixiv "), "{before}");
        schedule.fanbox.daily_saves += 1;
        assert_ne!(schedule.summary(), before);
        schedule.pixiv.new_works_hours = 0;
        assert!(schedule.summary().contains("pixiv 新作は確認しない"));
        schedule.pixiv.new_works_hours = 24;
        schedule.pixiv.daily_saves = 10_000;
        assert!(schedule.summary().contains("pixiv 新作1日1回"));
        assert!(schedule.summary().contains("上限10,000作品"));
        schedule.pixiv.new_works_hours = 72;
        assert!(schedule.summary().contains("pixiv 新作3日ごと"));
    }
}
