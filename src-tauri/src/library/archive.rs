use super::{
    publish::{is_stage_name, StagedCopy, BACKUP_STAGE_PREFIX},
    repository::{VerifyScope, CREATION_MARKER, LIBRARY_MARKER},
    shipment::{chunks_of, write_received},
    store::regular_directory,
    Error, Library, LibraryId, Result, PART_MARKER,
};
use std::fs::{self, File, OpenOptions};
use std::path::Path;

/// 続けて共有する実体の数。
const SHARED_AT_ONCE: usize = 16_384;

fn is_backup_stage(name: &str) -> bool {
    is_stage_name(name, BACKUP_STAGE_PREFIX)
}

impl Library {
    /// 自立したバックアップを別ルートへ作る。元の棚を変更せず、未完成の棚を公開しない。
    pub fn backup(&self, destination: &Path) -> Result<()> {
        self.backup_sharing(destination, None, &|| false)
            .map(|_| ())
    }

    /// `backup` と同じ写しを作る。前の写し `base` があれば、変わっていない実体をハードリンクで
    /// 共有し、増えた分だけを写す。元の棚とは実体を共有しないので、元が壊れても写しは残る。
    /// 使い回す実体の確かめ方は `reusable_objects`。壊れていれば
    /// 元の棚から写し直す。増えたバイト数を返す。`canceled` が真を返したら打ち切り、作業フォルダーは次の写しが片付ける。
    pub(crate) fn backup_sharing(
        &self,
        destination: &Path,
        base: Option<&Library>,
        canceled: &(dyn Fn() -> bool + Sync),
    ) -> Result<u64> {
        let parent = destination
            .parent()
            .ok_or_else(|| Error::UnsafePath(destination.into()))?;
        regular_directory(parent)?;
        if destination.try_exists()? {
            return Err(Error::UnsafePath(destination.into()));
        }
        let _alone = Self::clear_unfinished_backups(parent)?;
        // 写す途中で、写し元の台帳が参照しなくなった実体を回収されないようにする。
        let _turn = self.storage_gate.lock().map_err(|_| Error::Busy)?;
        let stage = StagedCopy::new(destination, BACKUP_STAGE_PREFIX)?;
        match self.write_backup(&stage.path(), base, canceled) {
            // 数十万の実体の片付けで停止を待たせない。
            Err(Error::Canceled) => {
                std::mem::forget(stage);
                Err(Error::Canceled)
            }
            result => {
                let added = result?;
                stage.publish(self.id, LIBRARY_MARKER)?;
                Ok(added)
            }
        }
    }

    /// 打ち切った写しの作業フォルダーを消す。返す錠を持つ間は、同じ親でほかの写しを作れない。
    pub(crate) fn clear_unfinished_backups(parent: &Path) -> Result<File> {
        // 同じ親に書く別のバックアップが、作業中のフォルダーを消さないようにする。
        let lock = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(parent.join(".piep-backup.lock"))?;
        lock.lock()?;
        for entry in fs::read_dir(parent)? {
            let entry = entry?;
            let path = entry.path();
            if entry.file_name().to_str().is_some_and(is_backup_stage)
                && regular_directory(&path).is_ok()
                && !path.join(LIBRARY_MARKER).try_exists()?
                && !path.join(PART_MARKER).try_exists()?
                && !path.join(CREATION_MARKER).try_exists()?
            {
                fs::remove_dir_all(path)?;
            }
        }
        Ok(lock)
    }

    fn write_backup(
        &self,
        stage: &Path,
        base: Option<&Library>,
        canceled: &(dyn Fn() -> bool + Sync),
    ) -> Result<u64> {
        let backup = Library::create_staged_copy(stage, self.id)?;
        {
            // 読み取りの接続から一度に写す。書き手を待たせず、一つの時点の台帳になる。
            let source = self.reader()?;
            let mut target = backup.conn.lock().map_err(|_| Error::Busy)?;
            let copying = rusqlite::backup::Backup::new(&source, &mut target)?;
            copying.run_to_completion(i32::MAX, std::time::Duration::from_millis(5), None)?;
        }
        // コピー先 DB の固定された参照を読む。実体は不変なので元の書き手を長時間止めない。
        let chunks = chunks_of(&*backup.reader()?)?;
        let mut fresh = Vec::new();
        if let Some(base) = base {
            let reusable = base.reusable_objects(LibraryId::now_v7())?;
            let mut shared = Vec::new();
            for chunk in chunks {
                let target = if reusable.contains(&chunk)? {
                    &mut shared
                } else {
                    &mut fresh
                };
                target.push(chunk);
            }
            // 一度に渡すと、数十万の共有が終わるまで中止が効かない。
            for shared in shared.chunks(SHARED_AT_ONCE) {
                if canceled() {
                    return Err(Error::Canceled);
                }
                backup.objects.adopt_chunks(&base.objects, shared)?;
            }
        } else {
            fresh = chunks;
        }
        let added = std::sync::atomic::AtomicU64::new(0);
        piep_storage::in_shares(&fresh, |chunks| {
            for chunk in chunks {
                if canceled() {
                    return Err(Error::Canceled);
                }
                // 圧縮したまま写し、読み出しと書き込みの両方で中身を確かめる。
                let mut encoded = Vec::new();
                self.objects.export_chunk(chunk, &mut encoded)?;
                added.fetch_add(encoded.len() as u64, std::sync::atomic::Ordering::Relaxed);
                backup
                    .objects
                    .import_chunk(chunk, std::io::Cursor::new(encoded))?;
            }
            Ok(())
        })?;
        let fresh = fresh.into_iter().map(|chunk| chunk.id).collect();
        backup.verify_scoped(VerifyScope {
            previous: base.map(|base| (base, &fresh)),
            canceled,
        })?;
        {
            let conn = backup.conn.lock().map_err(|_| Error::Busy)?;
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        }
        // 受け取った棚の写しから戻しても、そこで保存した作品を次の入れ替えで引き継げるようにする。
        if let Some(sequence) = self.received_sequence()? {
            write_received(stage, sequence)?;
        }
        let database = fs::metadata(stage.join("library.db"))?.len();
        Ok(added.into_inner() + database)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::{Capture, EntityKind};
    use std::collections::BTreeMap;

    #[test]
    fn inspecting_a_backup_keeps_its_database_and_pending_migration_task() {
        let root = tempfile::tempdir().unwrap();
        let source = Library::create(&root.path().join("source")).unwrap();
        let path = root.path().join("backup");
        source
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO library_tasks(name, created_at) VALUES('fold_volatile_revisions', 0)",
                [],
            )
            .unwrap();
        source.backup(&path).unwrap();
        let database_files = || {
            ["library.db", "library.db-wal", "library.db-shm"].map(|name| {
                match fs::read(path.join(name)) {
                    Ok(bytes) => Some(bytes),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                    Err(error) => panic!("写しの台帳を読めません: {error}"),
                }
            })
        };
        let before = database_files();
        {
            let copy = Library::open_backup(&path).unwrap();
            assert_eq!(copy.source_root(), path.canonicalize().unwrap());
            copy.verify().unwrap();
            let pending: i64 = copy
                .reader()
                .unwrap()
                .query_row("SELECT count(*) FROM library_tasks", [], |r| r.get(0))
                .unwrap();
            assert_eq!(pending, 1);
            assert_eq!(database_files(), before);
        }
        assert_eq!(database_files(), before);
        {
            let served = Library::open_matching(&path, source.id).unwrap();
            let pending: i64 = served
                .reader()
                .unwrap()
                .query_row("SELECT count(*) FROM library_tasks", [], |r| r.get(0))
                .unwrap();
            assert_eq!(pending, 1);
        }
        let desktop = Library::open(&path).unwrap();
        let pending: i64 = desktop
            .reader()
            .unwrap()
            .query_row("SELECT count(*) FROM library_tasks", [], |r| r.get(0))
            .unwrap();
        assert_eq!(pending, 0);
    }

    #[test]
    fn interrupted_publish_of_backup_can_be_retried() {
        let root = std::env::temp_dir().join(format!("piep-backup-test-{}", LibraryId::now_v7()));
        fs::create_dir(&root).unwrap();
        let source = Library::create(&root.join("source")).unwrap();
        let destination = root.join("backup");

        crate::library::publish::tests::interrupt_next_publish(LIBRARY_MARKER);
        assert!(matches!(source.backup(&destination), Err(Error::Canceled)));
        assert!(!destination.exists());

        source.backup(&destination).unwrap();
        Library::open_matching(&destination, source.id)
            .unwrap()
            .verify()
            .unwrap();
        drop(source);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_failed_backup_never_exposes_a_completed_library() {
        let root = std::env::temp_dir().join(format!("piep-backup-test-{}", LibraryId::now_v7()));
        fs::create_dir(&root).unwrap();
        let original = root.join("source");
        let destination = root.join("copy");
        let source = Library::create(&original).unwrap();
        let file = source
            .store_original(&b"test original".to_vec().into())
            .unwrap();
        let hash = file.chunks[0].id.to_string();
        // テスト専用の棚で実体破損を再現する。稼働棚には触れない。
        fs::write(
            original
                .join("objects/v1")
                .join(&hash[..2])
                .join(format!("{hash}.obj")),
            b"damaged",
        )
        .unwrap();
        assert!(source.backup(&destination).is_err());
        assert!(!destination.exists());
        assert!(!fs::read_dir(&root).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_str()
            .is_some_and(is_backup_stage)));
        drop(source);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn a_new_backup_removes_only_stale_backup_stage_directories() {
        let root = std::env::temp_dir().join(format!("piep-backup-test-{}", LibraryId::now_v7()));
        fs::create_dir(&root).unwrap();
        let source = Library::create(&root.join("source")).unwrap();
        let stale = root.join(format!(".piep-backup-{}.part", LibraryId::now_v7()));
        let ready = stale.join("copy");
        fs::create_dir_all(&ready).unwrap();
        Library::write_format_marker(&ready.join(LIBRARY_MARKER), source.id).unwrap();
        let unrelated = [
            root.join("other.part"),
            root.join(".piep-backup-not-an-id.part"),
            root.join(".piep-backup-00000000-0000-4000-8000-000000000000.part"),
            root.join(format!(".piep-part-{}.part", LibraryId::now_v7())),
        ];
        for path in &unrelated {
            fs::create_dir(path).unwrap();
        }
        let file = root.join(format!(".piep-backup-{}.part", LibraryId::now_v7()));
        fs::write(&file, b"keep").unwrap();
        let published = root.join(format!(".piep-backup-{}.part", LibraryId::now_v7()));
        source.backup(&published).unwrap();

        let destination = root.join("copy");
        source.backup(&destination).unwrap();
        assert!(!stale.exists());
        assert!(unrelated.iter().all(|path| path.is_dir()));
        assert_eq!(fs::read(&file).unwrap(), b"keep");
        Library::open(&published).unwrap().verify().unwrap();
        Library::open(&destination).unwrap().verify().unwrap();
        drop(source);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_backup_reopens_without_its_source_and_preserves_original_files() {
        let root = std::env::temp_dir().join(format!("piep-backup-test-{}", LibraryId::now_v7()));
        fs::create_dir(&root).unwrap();
        let original = root.join("source");
        let destination = root.join("copy");
        let source = Library::create(&original).unwrap();
        let saved = source
            .capture(Capture {
                acquired_at: None,
                request_id: LibraryId::now_v7(),
                provider: "local".into(),
                external_key: "one".into(),
                kind: EntityKind::Work,
                route: "test".into(),
                raw: b"{ \"unchanged\": true }\r\n".to_vec().into(),
                metadata: BTreeMap::from([("title".into(), serde_json::json!("試験"))]),
                field_states: BTreeMap::new(),
                body: Some("完全に戻る本文\r\n".into()),
                media: vec![],
                attachments: vec![],
            })
            .unwrap();
        source.backup(&destination).unwrap();
        assert!(source.backup(&destination).is_err());
        drop(source);
        fs::rename(&original, root.join("unavailable-source")).unwrap();
        {
            let copy = Library::open(&destination).unwrap();
            assert_eq!(copy.works(10).unwrap()[0].title, "試験");
            let mut bytes = Vec::new();
            copy.read_body(saved.entity_id, saved.snapshot_id, &mut bytes)
                .unwrap();
            assert_eq!(bytes, "完全に戻る本文\r\n".as_bytes());
            copy.verify().unwrap();
        }
        fs::remove_dir_all(root).unwrap();
    }
}
