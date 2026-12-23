//! 配信中の棚で、監視している作品・作者・シリーズを一日一回確かめ、見つけた分を保存する。
//!
//! 仕事の記録は棚の中にあり、デスクトップ版から届く棚にはデスクトップ版の仕事も載っている。
//! 取り違えて続けないように、サーバーが始めた仕事は棚の外に控え、それだけを再開する。

use super::super::durable::write_atomic;
use super::super::update::set_value_kept;
use super::{edit_config, ServerPaths};
use crate::auth::saved::Vault;
use crate::commands::update_jobs::{self, JobEvents, JobHost};
use crate::library::Library;
use crate::models::{StartUpdateJobRequest, UpdateJobProgressDelta, UpdateJobSnapshot};
use crate::AppState;
use chrono::{Local, NaiveDate, NaiveDateTime, NaiveTime};
use serde::{Deserialize, Serialize};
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

/// サーバーが最後に始めた仕事。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LastRun {
    day: NaiveDate,
    /// 確かめる相手が無かった日は無い。
    job: Option<String>,
    /// サーバーの停止で区切った。次の起動で続ける。
    interrupted: bool,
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
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct LastRunStatus {
    day: NaiveDate,
    /// 仕事の状態。確かめる相手が無かった日は無い。
    status: Option<String>,
    processed: i64,
    totals: i64,
    saved: i64,
    errors: i64,
}

pub(crate) fn updates_status(updates: Option<&ScheduledUpdates>, vault: &Vault) -> UpdatesStatus {
    let connected = vault.status();
    let schedule = updates.map(ScheduledUpdates::schedule).unwrap_or_default();
    UpdatesStatus {
        available: updates.is_some(),
        enabled: schedule.enabled,
        time: schedule.at.format("%H:%M").to_string(),
        credentials: [
            ("pixiv", connected.pixiv.is_some()),
            ("fanbox", connected.fanbox.is_some()),
        ]
        .into_iter()
        .filter_map(|(source, present)| present.then_some(source))
        .collect(),
        last_run: updates.and_then(|updates| {
            updates
                .last_status()
                .inspect_err(|error| log::warn!("{error}"))
                .ok()
                .flatten()
        }),
    }
}

pub(crate) struct ScheduledUpdates {
    host: JobHost,
    schedule: Mutex<Schedule>,
    record: PathBuf,
    vault: Arc<Vault>,
}

impl ScheduledUpdates {
    pub(super) fn new(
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
            },
            schedule: Mutex::new(schedule),
            record: state.join("scheduled-updates.json"),
            vault,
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
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|error| format!("定期の更新確認の記録を読めません: {error}")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("定期の更新確認の記録を読めません: {error}")),
        }
    }

    fn last_status(&self) -> Result<Option<LastRunStatus>, String> {
        let Some(run) = self.last_run()? else {
            return Ok(None);
        };
        // 棚が入れ替わると、前の棚の仕事の記録は無い。
        let job = run
            .job
            .and_then(|job| self.host.state.jobs().update_job_snapshot(&job).ok());
        Ok(Some(LastRunStatus {
            day: run.day,
            processed: job.as_ref().map_or(0, |job| job.processed),
            totals: job.as_ref().map_or(0, |job| job.totals),
            saved: job.as_ref().map_or(0, |job| job.saved_count),
            errors: job.as_ref().map_or(0, |job| job.error_count),
            status: job.map(|job| job.status),
        }))
    }

    fn remember(&self, run: &LastRun) -> Result<(), String> {
        let bytes = serde_json::to_vec(run).map_err(|error| error.to_string())?;
        write_atomic(&self.record, &bytes)
    }

    /// 前の起動で途中になった仕事を続ける。棚が入れ替わって仕事の記録が無ければ、次の予定に任せる。
    async fn resume(&self) -> Result<(), String> {
        let last = self.last_run()?;
        let job = last.as_ref().and_then(|run| run.job.clone());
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
        let (Some(mut run), Some(job), true) = (last, job, unfinished && self.schedule().enabled)
        else {
            return Ok(());
        };
        update_jobs::resume_job(&self.host, &job, false, self.vault.update_credentials()).await?;
        run.interrupted = false;
        self.remember(&run)
    }

    async fn start(&self, day: NaiveDate) -> Result<(), String> {
        let request = StartUpdateJobRequest {
            scope: "all".into(),
            mode: "auto_save".into(),
            work_ids: None,
            target_ids: None,
            watch_saved: Some(false),
            new_works_only: None,
            adhoc_targets: None,
        };
        let started =
            update_jobs::start_check(&self.host, request, self.vault.update_credentials()).await?;
        if started.is_none() {
            log::info!("更新を確かめる相手が無いため、今日の定期の更新確認は行いません");
        }
        self.remember(&LastRun {
            day,
            job: started.map(|snapshot| snapshot.job_id),
            interrupted: false,
        })
    }

    /// 取得中の作品で区切って止める。
    async fn stop(&self) -> Result<(), String> {
        let Some(mut run) = self.last_run()? else {
            return Ok(());
        };
        let Some(job) = run.job.clone() else {
            return Ok(());
        };
        if !update_jobs::is_running(&job) {
            return Ok(());
        }
        // 控えてから止める。逆だと、間で落ちたときに人が止めた仕事と見分けられない。
        run.interrupted = true;
        self.remember(&run)?;
        if !update_jobs::interrupt_job(&self.host, &job, STOP_LIMIT).await? {
            log::warn!(
                "取得中の作品が区切れないまま止まります。次の起動でその作品からやり直します"
            );
        }
        Ok(())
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
    loop {
        tokio::select! {
            biased;
            _ = &mut stop => break,
            _ = tick.tick() => {}
        }
        if retry_at.is_some_and(|retry| tokio::time::Instant::now() < retry) {
            continue;
        }
        let schedule = updates.schedule();
        let due = due_day(Local::now().naive_local(), schedule.at, spread, started);
        let Some(day) = due.filter(|_| schedule.enabled) else {
            continue;
        };
        let result = match updates.last_run() {
            Ok(Some(last)) if last.day >= day => continue,
            Ok(_) => updates.start(day).await,
            Err(error) => Err(error),
        };
        retry_at = result.err().map(|error| {
            log::error!("定期の更新確認を始められません: {error}");
            tokio::time::Instant::now() + Duration::from_secs(15 * 60)
        });
    }
    if let Err(error) = updates.stop().await {
        log::error!("定期の更新確認を区切れません: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::{LibraryId, WorkSave};
    use crate::models::UpdateJobItemInput;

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
                job: Some(job.into()),
                interrupted,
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
        assert_eq!(last.status.as_deref(), Some("completed"));
        assert_eq!((last.processed, last.totals), (1, 1));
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
    async fn a_record_from_a_replaced_shelf_is_left_to_the_next_schedule() {
        let (_root, updates) = fixture();
        remember(&updates, &LibraryId::now_v7().to_string(), true);
        updates.resume().await.unwrap();
    }

    #[tokio::test]
    async fn a_day_without_anything_to_check_is_recorded_once() {
        let (_root, updates) = fixture();
        let day = NaiveDate::from_ymd_opt(2026, 12, 23).unwrap();
        updates.start(day).await.unwrap();
        let last = updates.last_run().unwrap().unwrap();
        assert_eq!((last.day, last.job), (day, None));
        let status = updates_status(Some(&updates), &updates.vault);
        assert_eq!((status.enabled, status.time.as_str()), (true, "03:00"));
        assert_eq!(status.last_run.unwrap().status, None);
        updates.stop().await.unwrap();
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
}
