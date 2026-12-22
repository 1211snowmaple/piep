//! 配信中の棚から、検証済みの自立した写しを日ごとに作る。

use crate::library::Library;
use chrono::{Local, NaiveDate, NaiveTime};
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct BackupConfig {
    time: String,
    keep: usize,
}

impl Default for BackupConfig {
    fn default() -> Self {
        Self {
            time: "04:00".into(),
            keep: 7,
        }
    }
}

impl BackupConfig {
    pub(super) fn schedule(&self) -> Result<(NaiveTime, usize), String> {
        if !(1..=30).contains(&self.keep) {
            return Err("server.toml の backup.keep は 1〜30 にしてください".into());
        }
        NaiveTime::parse_from_str(&self.time, "%H:%M")
            .map(|time| (time, self.keep))
            .map_err(|_| "server.toml の backup.time は時:分で指定してください".into())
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

fn dated_copy(name: &std::ffi::OsStr) -> Option<NaiveDate> {
    let name = name.to_str()?;
    let date = NaiveDate::parse_from_str(name, "%Y-%m-%d").ok()?;
    (date.to_string() == name).then_some(date)
}

/// 完成した日付の写しだけを整理する。今日の写しを作れなかったら何も消さない。
///
/// 一番新しい写しと変わらない実体は共有するので、日ごとに増えるのは変わった分だけになる。
fn backup_day(
    library: &Library,
    root: &Path,
    day: NaiveDate,
    keep: usize,
    canceled: &(dyn Fn() -> bool + Sync),
) -> Result<bool, String> {
    let backups = root.join("shelf-backups");
    safe_directory(&backups)?;
    let parent = backups.join(library.id.to_string());
    safe_directory(&parent)?;
    let destination = parent.join(day.to_string());
    if destination
        .try_exists()
        .map_err(|error| error.to_string())?
    {
        if Library::backup_identity(&destination).map_err(|error| error.to_string())? != library.id
        {
            return Err("同じ日付に別の棚の写しがあります".into());
        }
        return Ok(false);
    }
    let older = managed_copies(library, &parent, day)?;
    // 前の写しを開けなければ、共有せずに全部を写す。
    let base = older.first().and_then(|path| {
        Library::open_backup(path)
            .inspect_err(|error| log::warn!("前の写しを開けないため、全部を写します: {error}"))
            .ok()
    });
    library
        .backup_sharing(&destination, base.as_deref(), canceled)
        .map_err(|error| error.to_string())?;
    drop(base);
    // 今日の写しも数に含める。
    for path in older.iter().skip(keep.saturating_sub(1)) {
        fs::remove_dir_all(path).map_err(|error| error.to_string())?;
    }
    Ok(true)
}

/// この棚の日ごとの写し（新しい順）。別名のファイルや、同じ名前でもこの棚の写しと
/// 確かめられない物は含めない。
fn managed_copies(
    library: &Library,
    parent: &Path,
    day: NaiveDate,
) -> Result<Vec<PathBuf>, String> {
    let mut copies = Vec::new();
    for entry in fs::read_dir(parent).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let Some(date) = dated_copy(&entry.file_name()) else {
            continue;
        };
        if date < day
            && piep_storage::regular_directory(&path).is_ok()
            && Library::backup_identity(&path).is_ok_and(|id| id == library.id)
        {
            copies.push((date, path));
        }
    }
    copies.sort_unstable_by_key(|(date, _)| std::cmp::Reverse(*date));
    Ok(copies.into_iter().map(|(_, path)| path).collect())
}

pub(super) async fn run(
    library: Arc<Library>,
    root: PathBuf,
    at: NaiveTime,
    keep: usize,
    mut stop: tokio::sync::oneshot::Receiver<()>,
) {
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut completed = None;
    let mut retry_at = None;
    loop {
        tokio::select! {
            biased;
            _ = &mut stop => break,
            _ = tick.tick() => {}
        }
        let now = Local::now();
        let day = now.date_naive();
        if now.time() < at
            || completed == Some(day)
            || retry_at.is_some_and(|retry| tokio::time::Instant::now() < retry)
        {
            continue;
        }
        let shelf = Arc::clone(&library);
        let root = root.clone();
        let canceled = Arc::new(AtomicBool::new(false));
        let cancel = Arc::clone(&canceled);
        let mut copying = tokio::task::spawn_blocking(move || {
            backup_day(&shelf, &root, day, keep, &|| {
                canceled.load(Ordering::Relaxed)
            })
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
        match copied {
            Ok(Ok(created)) => {
                completed = Some(day);
                retry_at = None;
                if created {
                    log::info!("配信中の棚のバックアップが完了しました（{day}）");
                }
            }
            Ok(Err(error)) => {
                retry_at = Some(tokio::time::Instant::now() + Duration::from_secs(15 * 60));
                log::error!("配信中の棚のバックアップに失敗しました（{day}）: {error}");
            }
            Err(error) => {
                log::error!("バックアップの処理を続けられません: {error}");
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_schedule_started_after_its_time_publishes_today_and_stops() {
        let root = tempfile::tempdir().unwrap();
        let library = Arc::new(Library::create(&root.path().join("shelf")).unwrap());
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let directory = root
            .path()
            .join("shelf-backups")
            .join(library.id.to_string());
        let task = tokio::spawn(run(
            Arc::clone(&library),
            root.path().to_path_buf(),
            NaiveTime::MIN,
            7,
            stopped,
        ));
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let day = Local::now().date_naive();
                if Library::backup_identity(&directory.join(day.to_string())).ok()
                    == Some(library.id)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        stop.send(()).unwrap();
        task.await.unwrap();
    }

    #[test]
    fn one_verified_copy_per_day_and_only_managed_old_copies_are_trimmed() {
        let root = tempfile::tempdir().unwrap();
        let library = Library::create(&root.path().join("shelf")).unwrap();
        let file = library
            .store_original(&"バックアップの試験".as_bytes().to_vec().into())
            .unwrap();
        let first = NaiveDate::from_ymd_opt(2026, 12, 20).unwrap();
        assert!(backup_day(&library, root.path(), first, 1, &|| false).unwrap());
        assert!(!backup_day(&library, root.path(), first, 1, &|| false).unwrap());
        let parent = root
            .path()
            .join("shelf-backups")
            .join(library.id.to_string());
        let unrelated = parent.join("2026-12-19");
        fs::create_dir(&unrelated).unwrap();
        let next = first.succ_opt().unwrap();
        assert!(backup_day(&library, root.path(), next, 1, &|| false).unwrap());
        assert!(!parent.join(first.to_string()).exists());
        assert!(unrelated.exists());
        let restored = Library::open_backup(&parent.join(next.to_string())).unwrap();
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
        let first = NaiveDate::from_ymd_opt(2026, 12, 20).unwrap();
        assert!(backup_day(&library, root.path(), first, 7, &|| false).unwrap());
        library
            .store_original(&"次の日に増えた実体".as_bytes().to_vec().into())
            .unwrap();
        let next = first.succ_opt().unwrap();
        assert!(backup_day(&library, root.path(), next, 7, &|| true).is_err());
        let parent = root
            .path()
            .join("shelf-backups")
            .join(library.id.to_string());
        assert!(!parent.join(next.to_string()).exists());

        // 前の写しの実体が切れていたら、それは使わず元の棚から写し直す。
        let name = kept.chunks[0].id.to_string();
        let object = |day: NaiveDate| {
            parent
                .join(day.to_string())
                .join("objects/v1")
                .join(&name[..2])
                .join(format!("{name}.obj"))
        };
        assert!(backup_day(&library, root.path(), next, 7, &|| false).unwrap());
        // 共有した実体は、片方に書くともう片方にも現れる。
        fs::write(object(next), b"bad").unwrap();
        assert_eq!(fs::read(object(first)).unwrap(), b"bad");
        let third = next.succ_opt().unwrap();
        assert!(backup_day(&library, root.path(), third, 7, &|| false).unwrap());
        Library::open_backup(&parent.join(third.to_string()))
            .unwrap()
            .verify()
            .unwrap();
        // 元の棚の実体とは共有しない。
        fs::write(object(third), b"bad").unwrap();
        library.verify().unwrap();
    }
}
