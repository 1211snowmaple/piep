//! 試験用の一時フォルダー。終わったら必ず消し、消し残したら試験を落とす。

use crate::server::store::random_token;
use std::cell::RefCell;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// 別のスレッドがファイルを放すのを待つ上限。
const CLEANUP_LIMIT: Duration = Duration::from_secs(5);

pub(crate) struct TestRoot(pub(crate) PathBuf);

impl TestRoot {
    pub(crate) fn new(label: &str) -> Self {
        Self(std::env::temp_dir().join(format!("piep-test-{label}-{}", random_token(9))))
    }

    pub(crate) fn created(label: &str) -> Self {
        let root = Self::new(label);
        fs::create_dir_all(&root.0).expect("試験用のフォルダーを作れる");
        root
    }
}

impl Drop for TestRoot {
    /// tokio の試験では、受け付けた接続ごとのタスクが棚や DB を握ったまま、ランタイムが
    /// 終わるまで残る（`JoinHandle::abort` は待ち受けのタスクを止めるだけ）。Windows では
    /// 開いているファイルを消せず、ここで待ってもランタイムが進まない。消せなければ
    /// スレッドの終わりまで持ち越す。ランタイムは試験の関数の中で終わるので、その時には放されている。
    fn drop(&mut self) {
        if tokio::runtime::Handle::try_current().is_err() {
            remove_or_fail(&self.0);
        } else if remove(&self.0).is_err() {
            let path = std::mem::take(&mut self.0);
            LEFTOVERS.with(|leftovers| leftovers.0.borrow_mut().push(path));
        }
    }
}

struct Leftovers(RefCell<Vec<PathBuf>>);

thread_local! {
    static LEFTOVERS: Leftovers = const { Leftovers(RefCell::new(Vec::new())) };
}

impl Drop for Leftovers {
    fn drop(&mut self) {
        for path in self.0.get_mut() {
            remove_or_fail(path);
        }
    }
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound && !path.exists() => Ok(()),
        result => result,
    }
}

fn remove_or_fail(path: &Path) {
    let started = Instant::now();
    while let Err(error) = remove(path) {
        if started.elapsed() < CLEANUP_LIMIT {
            std::thread::sleep(Duration::from_millis(10));
            continue;
        }
        let message = format!(
            "試験用のフォルダー {} を消せません: {error}",
            path.display()
        );
        // すでに落ちている試験では、元の失敗を隠さない。
        if std::thread::panicking() {
            eprintln!("{message}");
            return;
        }
        panic!("{message}");
    }
}

#[test]
fn a_folder_held_by_a_running_task_is_removed_after_the_runtime_ends() {
    let path = std::thread::spawn(|| {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(async {
                let root = TestRoot::created("held");
                let database = rusqlite::Connection::open(root.0.join("held.db")).unwrap();
                database.execute_batch("CREATE TABLE held(id)").unwrap();
                tokio::spawn(async move {
                    let _database = database;
                    std::future::pending::<()>().await;
                });
                root.0.clone()
            })
    })
    .join()
    .unwrap();
    assert!(!path.exists());
}
