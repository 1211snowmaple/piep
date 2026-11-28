//! 取得処理が棚に渡す前の画像・添付を置く場所。

use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const ROOT_LOCK: &str = ".sweep.lock";
const WORK_LOCK: &str = ".active.lock";
const FILES: &str = "files";

fn lock_file(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
}

fn lock_root(root: &Path) -> io::Result<File> {
    let metadata = fs::symlink_metadata(root)?;
    if !is_plain_directory(&metadata) {
        return Err(io::Error::other(
            "取得の作業領域が通常のフォルダーではありません",
        ));
    }
    let file = lock_file(&root.join(ROOT_LOCK))?;
    // 作業フォルダーの作成から使用中の錠を取るまでと、錠を閉じて削除するまでを保護する。
    // この錠のファイルは、別のプロセスが同じファイルを開けるように残す。
    file.lock()?;
    Ok(file)
}

fn is_plain_directory(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    metadata.is_dir()
}

fn remove_folder(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn remove_inactive(path: &Path) -> io::Result<()> {
    if !is_plain_directory(&fs::symlink_metadata(path)?) {
        return Ok(());
    }
    match File::options()
        .read(true)
        .write(true)
        .open(path.join(WORK_LOCK))
    {
        Ok(file) => match file.try_lock() {
            Ok(()) => drop(file),
            Err(TryLockError::WouldBlock) => return Ok(()),
            Err(TryLockError::Error(error)) => return Err(error),
        },
        // フォルダーを作った直後に停止した場合、使用中の錠はまだない。
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    remove_folder(path)
}

pub(crate) fn sweep(root: &Path) -> io::Result<()> {
    let _root_lock = match lock_root(root) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        if !name.to_str().is_some_and(|name| {
            name.len() == 32 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
        }) {
            continue;
        }
        let path = entry.path();
        if let Err(error) = remove_inactive(&path) {
            log::warn!(
                "取得の作業フォルダーを回収できません: {}: {error}",
                path.display()
            );
        }
    }
    Ok(())
}

pub(crate) struct WorkDir {
    files: PathBuf,
    lock: Option<File>,
}

impl WorkDir {
    fn create_in(root: &Path) -> io::Result<Self> {
        fs::create_dir_all(root)?;
        let _root_lock = lock_root(root)?;
        let path = root.join(uuid::Uuid::now_v7().simple().to_string());
        fs::create_dir(&path)?;
        // 資産処理が親を調べても、別の取得のフォルダーが候補に入らない。
        let files = path.join(FILES);
        let locked = lock_file(&path.join(WORK_LOCK)).and_then(|file| {
            file.lock()?;
            fs::create_dir(&files)?;
            Ok(file)
        });
        match locked {
            Ok(lock) => Ok(Self {
                files,
                lock: Some(lock),
            }),
            Err(error) => {
                if let Err(cleanup) = remove_folder(&path) {
                    log::warn!(
                        "取得の作業フォルダーを消せません: {}: {cleanup}",
                        path.display()
                    );
                }
                Err(error)
            }
        }
    }

    pub(crate) async fn create(root: &Path) -> Result<Arc<Self>, String> {
        let root = root.to_owned();
        tokio::task::spawn_blocking(move || Self::create_in(&root).map(Arc::new))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| format!("取得の作業フォルダーを作れません: {error}"))
    }

    pub(crate) fn path(&self) -> &Path {
        &self.files
    }

    /// 通常の終了時は後片付けを待つ。途中で処理を抜けても最後の所有者が削除する。
    pub(crate) async fn remove(self: Arc<Self>) {
        if let Err(error) = tokio::task::spawn_blocking(move || drop(self)).await {
            log::warn!("取得の作業フォルダーの片付けが途中で止まりました: {error}");
        }
    }
}

impl Drop for WorkDir {
    fn drop(&mut self) {
        let path = self.files.parent().expect("作業フォルダーの直下");
        let root = path.parent().expect("作業領域の直下");
        let result = lock_root(root).and_then(|_root_lock| {
            // Windows でも削除できるように、使用中の錠を先に閉じる。
            drop(self.lock.take());
            remove_folder(path)
        });
        if let Err(error) = result {
            log::warn!(
                "取得の作業フォルダーを消せません: {}: {error}",
                path.display()
            );
        }
    }
}

#[cfg(test)]
pub(crate) fn directory_count(root: &Path) -> usize {
    match fs::read_dir(root) {
        Ok(entries) => entries
            .map(|entry| entry.unwrap().file_type().unwrap())
            .filter(|kind| kind.is_dir())
            .count(),
        Err(error) if error.kind() == ErrorKind::NotFound => 0,
        Err(error) => panic!("作業領域を確認できません: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("piep-fetch-test-{}", uuid::Uuid::now_v7())))
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = remove_folder(&self.0);
        }
    }

    #[test]
    fn sweep_removes_work_left_by_an_earlier_process() {
        let root = TempRoot::new();
        let abandoned = root.0.join(uuid::Uuid::now_v7().simple().to_string());
        fs::create_dir_all(abandoned.join(FILES)).unwrap();
        let file = lock_file(&abandoned.join(WORK_LOCK)).unwrap();
        file.lock().unwrap();
        fs::write(abandoned.join(FILES).join("unfinished"), b"partial").unwrap();
        // プロセスが停止すると使用中の錠だけが解放される。
        drop(file);
        let before_lock = root.0.join(uuid::Uuid::now_v7().simple().to_string());
        fs::create_dir(&before_lock).unwrap();
        let unrelated = root.0.join("unrelated");
        fs::create_dir(&unrelated).unwrap();

        sweep(&root.0).unwrap();

        assert!(!abandoned.exists());
        assert!(!before_lock.exists());
        assert!(unrelated.is_dir());
    }

    #[test]
    fn sweep_leaves_a_live_work_dir_until_its_guard_drops() {
        let root = TempRoot::new();
        let live = WorkDir::create_in(&root.0).unwrap();
        let path = live.path().parent().unwrap().to_owned();
        let file = live.path().join("in-use");
        fs::write(&file, b"active").unwrap();

        sweep(&root.0).unwrap();

        assert_eq!(fs::read(&file).unwrap(), b"active");
        drop(live);
        assert!(!path.exists());
    }
}
