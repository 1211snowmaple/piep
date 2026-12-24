//! 配信中の棚から、検証済みの自立した写しを日ごとに作る。設定の画面からも頼める。

use crate::library::Library;
use chrono::{DateTime, Datelike, Local, NaiveDate, NaiveDateTime, NaiveTime, TimeZone};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

const NAME_FORMAT: &str = "%Y-%m-%d-%H%M%S";

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct BackupConfig {
    time: String,
    keep: usize,
    weekly: usize,
}

impl Default for BackupConfig {
    fn default() -> Self {
        Self {
            time: "04:00".into(),
            keep: 7,
            weekly: 4,
        }
    }
}

/// 残す数。日ごとに数えたあと、それより古い分から週ごとに一つ残す。
#[derive(Debug, Clone, Copy)]
pub(super) struct Keep {
    daily: usize,
    weekly: usize,
}

impl BackupConfig {
    /// 毎日始める時刻と、残す数。
    pub(super) fn schedule(&self) -> Result<(NaiveTime, Keep), String> {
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
        NaiveTime::parse_from_str(&self.time, "%H:%M")
            .map(|time| (time, keep))
            .map_err(|_| "server.toml の backup.time は時:分で指定してください".into())
    }
}

/// `/api/admin/status` に載せるバックアップの様子。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupStatus {
    /// 毎日始める時刻（`04:00`）。設定が無ければ無い。
    time: Option<String>,
    running: bool,
    /// いちばん新しい写しを作り始めた時刻。
    last_at: Option<DateTime<Local>>,
    copies: usize,
    /// 最後の試みが失敗したか。理由はサーバーの記録に残す。
    failed: bool,
}

#[derive(Default)]
struct Progress {
    running: bool,
    last: Option<NaiveDateTime>,
    copies: usize,
    failed: bool,
}

/// 配信中の棚のバックアップ。予定と、頼まれた分を同じ係が一つずつ作る。
pub(crate) struct Backups {
    library: Arc<Library>,
    root: PathBuf,
    at: Option<NaiveTime>,
    keep: Keep,
    asked: Notify,
    progress: Mutex<Progress>,
}

impl Backups {
    pub(super) fn new(
        library: Arc<Library>,
        root: PathBuf,
        schedule: Option<(NaiveTime, Keep)>,
    ) -> Result<Self, String> {
        let keep = match schedule {
            Some((_, keep)) => keep,
            // 毎日の設定が無くても、頼まれた写しが際限なく溜まらないようにする。
            None => BackupConfig::default().schedule()?.1,
        };
        Ok(Self {
            library,
            root,
            at: schedule.map(|(at, _)| at),
            keep,
            asked: Notify::new(),
            progress: Mutex::default(),
        })
    }

    fn progress(&self) -> std::sync::MutexGuard<'_, Progress> {
        self.progress
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    /// 今すぐ一つ作るよう頼む。作っている最中なら、それで足りるので重ねない。
    pub(crate) fn ask(&self) {
        let mut progress = self.progress();
        if !progress.running {
            progress.running = true;
            progress.failed = false;
            self.asked.notify_one();
        }
    }

    pub(crate) fn status(&self) -> BackupStatus {
        let progress = self.progress();
        BackupStatus {
            time: self.at.map(|at| at.format("%H:%M").to_string()),
            running: progress.running,
            last_at: progress
                .last
                .and_then(|last| Local.from_local_datetime(&last).earliest()),
            copies: progress.copies,
            failed: progress.failed,
        }
    }

    /// 今ある写しを数え直し、いちばん新しい写しの時刻を返す。
    fn refresh(&self) -> Result<Option<NaiveDateTime>, String> {
        let copies = managed_copies(&self.library, &shelf_directory(&self.root, &self.library)?)?;
        let last = copies.first().map(|(at, _)| *at);
        let mut progress = self.progress();
        progress.last = last;
        progress.copies = copies.len();
        Ok(last)
    }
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

/// この棚の写しを置く場所。
fn shelf_directory(root: &Path, library: &Library) -> Result<PathBuf, String> {
    let backups = root.join("shelf-backups");
    safe_directory(&backups)?;
    let parent = backups.join(library.id.to_string());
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

/// 写しを一つ作り、完成した写しだけを整理する。作れなかったら何も消さない。
///
/// 一番新しい写しと変わらない実体は共有するので、増えるのは変わった分だけになる。
fn back_up(
    library: &Library,
    root: &Path,
    at: NaiveDateTime,
    keep: Keep,
    canceled: &(dyn Fn() -> bool + Sync),
) -> Result<(), String> {
    let parent = shelf_directory(root, library)?;
    let destination = parent.join(at.format(NAME_FORMAT).to_string());
    let mut copies = managed_copies(library, &parent)?;
    // 時計が戻っていたら、先の時刻の写しを整理の数に入れない。
    copies.retain(|(copied, _)| *copied < at);
    // 前の写しを開けなければ、共有せずに全部を写す。
    let base = copies.first().and_then(|(_, path)| {
        Library::open_backup(path)
            .inspect_err(|error| log::warn!("前の写しを開けないため、全部を写します: {error}"))
            .ok()
    });
    library
        .backup_sharing(&destination, base.as_deref(), canceled)
        .map_err(|error| error.to_string())?;
    drop(base);
    copies.insert(0, (at, destination));
    for path in surplus(copies, keep) {
        fs::remove_dir_all(path).map_err(|error| error.to_string())?;
    }
    Ok(())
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
    library: &Library,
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
            && Library::backup_identity(&path).is_ok_and(|id| id == library.id)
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
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut retry_at = None;
    let counted = Arc::clone(&backups);
    let mut last = match tokio::task::spawn_blocking(move || counted.refresh()).await {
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
            _ = tick.tick() => false,
        };
        let now = Local::now().naive_local();
        let waiting = retry_at.is_some_and(|retry| tokio::time::Instant::now() < retry);
        if !asked && (waiting || !due(now, backups.at, last)) {
            continue;
        }
        backups.progress().running = true;
        let canceled = Arc::new(AtomicBool::new(false));
        let cancel = Arc::clone(&canceled);
        let task = Arc::clone(&backups);
        let mut copying = tokio::task::spawn_blocking(move || {
            back_up(&task.library, &task.root, now, task.keep, &|| {
                canceled.load(Ordering::Relaxed)
            })?;
            task.refresh()
        });
        let copied = tokio::select! {
            copied = &mut copying => copied,
            // サーバーの停止や棚の切り替えを、写し終わるまで待たせない。次の起動でやり直す。
            _ = &mut stop => {
                cancel.store(true, Ordering::Relaxed);
                let _ = copying.await;
                break;
            }
        };
        let failed = match copied {
            Ok(Ok(newest)) => {
                last = newest;
                retry_at = None;
                log::info!("配信中の棚のバックアップが完了しました（{now}）");
                false
            }
            Ok(Err(error)) => {
                retry_at = Some(tokio::time::Instant::now() + Duration::from_secs(15 * 60));
                log::error!("配信中の棚のバックアップに失敗しました（{now}）: {error}");
                true
            }
            Err(error) => {
                retry_at = Some(tokio::time::Instant::now() + Duration::from_secs(15 * 60));
                log::error!("バックアップの処理が異常終了しました: {error}");
                true
            }
        };
        let mut progress = backups.progress();
        progress.running = false;
        progress.failed = failed;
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

    #[tokio::test]
    async fn a_late_start_makes_todays_copy_and_another_is_made_only_when_asked() {
        let root = tempfile::tempdir().unwrap();
        let library = Arc::new(Library::create(&root.path().join("shelf")).unwrap());
        let backups = Arc::new(
            Backups::new(
                Arc::clone(&library),
                root.path().to_path_buf(),
                Some((NaiveTime::MIN, WEEK)),
            )
            .unwrap(),
        );
        assert_eq!(backups.status().time.as_deref(), Some("00:00"));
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
        let backups =
            Arc::new(Backups::new(Arc::clone(&library), root.path().into(), None).unwrap());
        backups.ask();
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(run(Arc::clone(&backups), stopped));
        copies(&backups, 1).await;
        assert_eq!(backups.status().time, None);
        stop.send(()).unwrap();
        task.await.unwrap();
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
    fn the_numbers_to_keep_have_limits() {
        let config = |keep, weekly| BackupConfig {
            keep,
            weekly,
            ..BackupConfig::default()
        };
        assert!(config(30, 52).schedule().is_ok());
        assert!(config(1, 0).schedule().is_ok());
        for (keep, weekly) in [(0, 4), (31, 4), (7, 53)] {
            assert!(config(keep, weekly).schedule().is_err());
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
        back_up(&library, root.path(), at(20, 4), one, &|| false).unwrap();
        // 時刻を付ける前の名前の写しも、この棚の写しとして整理する。
        let dated = parent.join("2026-12-20");
        fs::rename(parent.join(name(at(20, 4))), &dated).unwrap();
        let unrelated = parent.join("2026-12-19");
        fs::create_dir(&unrelated).unwrap();
        back_up(&library, root.path(), at(21, 4), one, &|| false).unwrap();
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
        back_up(&library, root.path(), first, WEEK, &|| false).unwrap();
        library
            .store_original(&"次の日に増えた実体".as_bytes().to_vec().into())
            .unwrap();
        assert!(back_up(&library, root.path(), next, WEEK, &|| true).is_err());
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
        back_up(&library, root.path(), next, WEEK, &|| false).unwrap();
        // 共有した実体は、片方に書くともう片方にも現れる。
        fs::write(object(next), b"bad").unwrap();
        assert_eq!(fs::read(object(first)).unwrap(), b"bad");
        back_up(&library, root.path(), third, WEEK, &|| false).unwrap();
        Library::open_backup(&copy(third))
            .unwrap()
            .verify()
            .unwrap();
        // 元の棚の実体とは共有しない。
        fs::write(object(third), b"bad").unwrap();
        library.verify().unwrap();
    }
}
