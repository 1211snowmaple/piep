//! 単独サーバーへ検証済みの棚の写しを置き、停止中に配信する世代を選ぶ。
use super::{
    backup, edit_config, load_config, lock_server, shipment, ReaderShelfConfig, ServerConfig,
    ServerPaths,
};
use crate::library::{protocol::Id, Library};
use crate::server::durable::write_atomic;
use piep_storage::{regular_directory, regular_file, sync_directory};
use std::fs;
use std::path::{Path, PathBuf};
use toml_edit::{value, DocumentMut, Item, Table};
use uuid::Uuid;

pub(super) fn generations(paths: &ServerPaths) -> PathBuf {
    paths.root.join("shelf-generations")
}

pub(super) fn generation_path(paths: &ServerPaths, generation: Id) -> Result<PathBuf, String> {
    let parent = generations(paths);
    regular_directory(&parent).map_err(|error| error.to_string())?;
    Ok(parent.join(generation.get().to_string()))
}

pub(super) fn stage(paths: &ServerPaths, source: &Path) -> Result<Id, String> {
    load_config(paths)?;
    let source = Library::open_backup(source)
        .map_err(|error| format!("写すライブラリを開けません: {error}"))?;
    let parent = generations(paths);
    let server_root = paths
        .root
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if server_root.starts_with(source.source_root()) {
        return Err("写すライブラリの内側へ配信用のライブラリを作れません".into());
    }
    match fs::create_dir(&parent) {
        Ok(()) => sync_directory(&paths.root).map_err(|error| error.to_string())?,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(format!("配信用の置き場を作れません: {error}")),
    }
    let generation = Id::new(Uuid::now_v7()).map_err(|error| error.to_string())?;
    let destination = generation_path(paths, generation)?;
    source
        .backup(&destination)
        .and_then(|()| Library::open_matching(&destination, source.id)?.mark_received())
        .map_err(|error| format!("配信用のライブラリを用意できません: {error}"))?;
    Ok(generation)
}

pub(super) fn activate(paths: &ServerPaths, generation: Id) -> Result<(), String> {
    let _lock = lock_server(paths)?;
    shipment::check_manual_activation(paths, generation)?;
    activate_verified(paths, generation)
}

fn activate_verified(paths: &ServerPaths, generation: Id) -> Result<(), String> {
    activate_locked(paths, generation, |_, library| {
        library
            .verify()
            .map_err(|error| format!("選んだライブラリを検証できません: {error}"))?;
        Ok(())
    })
}

/// 停止中のサーバーで、写し `snapshot` を新しい世代として置き、配る棚に選ぶ。元の写しには触れない。
/// 今の棚は先に控える。壊れていて控えられないときだけ `skip_backup` で進める。
pub(super) fn restore(
    paths: &ServerPaths,
    snapshot: &Path,
    skip_backup: bool,
) -> Result<Restored, String> {
    let _lock = lock_server(paths)?;
    check_no_trial(paths)?;
    let shelf = load_config(paths)?.shelf;
    let library = shelf.as_ref().map(|shelf| shelf.library_id.get());
    let source = backup::locate(paths, library, snapshot);
    let id = Library::backup_identity(&source)
        .map_err(|error| format!("{} を写しとして読めません: {error}", source.display()))?;
    if library.is_some_and(|library| library != id) {
        return Err("別のライブラリの写しなので戻せません".into());
    }
    let kept = match &shelf {
        Some(shelf) if !skip_backup => Some(backup::before_restore(paths, shelf).map_err(
            |error| {
                format!(
                    "今のライブラリを控えられないため、何も変えていません: {error}。今のライブラリが壊れているなら --skip-backup を付けてください"
                )
            },
        )?),
        _ => None,
    };
    let generation = stage(paths, &source)?;
    activate_verified(paths, generation)?;
    Ok(Restored { source, kept })
}

/// 戻した写しと、戻す前の棚の控え。
pub(super) struct Restored {
    pub(super) source: PathBuf,
    pub(super) kept: Option<PathBuf>,
}

fn check_no_trial(paths: &ServerPaths) -> Result<(), String> {
    if paths
        .config_trial()
        .try_exists()
        .map_err(|error| error.to_string())?
    {
        return Err(
            "接続設定の確認が残っています。一度サーバーを起動して結果を確かめてください".into(),
        );
    }
    Ok(())
}

/// 置き場の錠を持ったまま、棚の検査や引き継ぎを済ませてから配る世代を選ぶ。
pub(super) fn activate_locked(
    paths: &ServerPaths,
    generation: Id,
    prepare: impl FnOnce(Option<&ReaderShelfConfig>, &Library) -> Result<(), String>,
) -> Result<(), String> {
    let text = edit_config(paths, |path| {
        check_no_trial(paths)?;
        regular_file(path).map_err(|error| error.to_string())?;
        fs::read_to_string(path).map_err(|error| error.to_string())
    })?;
    let config: ServerConfig = toml::from_str(&text).map_err(|error| error.to_string())?;
    config.validate()?;
    let root = generation_path(paths, generation)?;
    let expected = config
        .shelf
        .as_ref()
        .map(|settings| settings.library_id.get());
    let library = Library::open_for_serving(&root, expected)
        .map_err(|error| format!("選んだライブラリを開けません: {error}"))?;
    prepare(config.shelf.as_ref(), &library)?;
    if config
        .shelf
        .as_ref()
        .is_some_and(|settings| settings.generation == Some(generation))
    {
        return sync_directory(&paths.root).map_err(|error| error.to_string());
    }
    edit_config(paths, |path| {
        check_no_trial(paths)?;
        let mut document: DocumentMut = text
            .parse()
            .map_err(|error: toml_edit::TomlError| error.to_string())?;
        let settings = document
            .entry("shelf")
            .or_insert(Item::Table(Table::new()))
            .as_table_like_mut()
            .ok_or("ライブラリの配信設定が不正です")?;
        settings.insert("library_id", value(library.id.to_string()));
        settings.insert("generation", value(generation.get().to_string()));
        // 以前の写しに戻す場合も、端末の同期の続きは新しい世代に切り替える。
        settings.insert("sync_epoch", value(Uuid::now_v7().to_string()));
        let written = document.to_string();
        let next: ServerConfig = toml::from_str(&written).map_err(|error| error.to_string())?;
        next.validate()?;
        if fs::read(path).map_err(|error| error.to_string())? != text.as_bytes() {
            return Err(
                "確認中に設定が変更されました。配信するライブラリの指定をやり直してください".into(),
            );
        }
        write_atomic(path, written.as_bytes())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::WorkSave;
    use crate::server::{store::ServerStore, tests::TestRoot};
    use serde_json::json;
    use std::sync::Arc;

    fn fixture() -> (TestRoot, ServerPaths, PathBuf) {
        let temp = TestRoot::created("v2-publish");
        let paths = ServerPaths::new(&temp.0.join("server")).unwrap();
        fs::create_dir_all(paths.state()).unwrap();
        fs::write(paths.config(), "# 設定を保つ\n[update]\nauto = false\n").unwrap();
        let source = temp.0.join("source");
        Library::create(&source).unwrap();
        (temp, paths, source)
    }

    fn add_work(source: &Path) {
        Library::open(source)
            .unwrap()
            .save_readable_work(
                WorkSave {
                    request: Uuid::now_v7(),
                    provider: "pixiv",
                    key: "1",
                    route: "test",
                    data: &json!({"detail":{"title":"配信する作品"},"text":"検証する本文"}),
                    assets: vec![],
                },
                None,
            )
            .unwrap();
    }

    #[test]
    fn publication_selects_a_verified_copy_and_rollback_uses_a_fresh_sync_epoch() {
        let (_temp, paths, source) = fixture();
        let first = stage(&paths, &source).unwrap();
        assert!(load_config(&paths).unwrap().shelf.is_none());
        add_work(&source);
        let second = stage(&paths, &source).unwrap();
        assert_ne!(first, second);
        // 用意した時点の番号が付き、ここから先の保存が配る側での保存になる。
        let received = |generation| {
            Library::open_backup(&generation_path(&paths, generation).unwrap())
                .unwrap()
                .received_sequence()
                .unwrap()
                .unwrap()
        };
        assert!(received(second) > received(first));
        activate(&paths, first).unwrap();
        let original = load_config(&paths).unwrap().shelf.unwrap();
        assert_eq!(original.generation, Some(first));
        let text = fs::read_to_string(paths.config()).unwrap();
        let text = format!(
            "{text}\n[shelf.readers]\nphone = \"{}\"\n",
            original.library_id.get()
        );
        fs::write(paths.config(), text).unwrap();
        let existing = lock_server(&paths).unwrap();
        assert!(activate(&paths, second).is_err());
        drop(existing);
        activate(&paths, second).unwrap();
        let next = load_config(&paths).unwrap();
        assert!(!next.update.auto);
        assert!(fs::read_to_string(paths.config())
            .unwrap()
            .contains("# 設定を保つ"));
        let next = next.shelf.unwrap();
        assert_eq!(next.generation, Some(second));
        assert_eq!(next.readers.get("phone"), Some(&original.library_id));
        assert_ne!(next.sync_epoch, original.sync_epoch);
        let store = Arc::new(ServerStore::open(&paths.store()).unwrap());
        let opened = next.open(&paths, Arc::clone(&store)).unwrap();
        assert_eq!(
            serde_json::to_value(opened.shelf_status().unwrap()).unwrap()["works"],
            "1"
        );
        drop(opened);
        activate(&paths, second).unwrap();
        assert_eq!(
            load_config(&paths).unwrap().shelf.unwrap().sync_epoch,
            next.sync_epoch
        );
        activate(&paths, first).unwrap();
        let restored = load_config(&paths).unwrap().shelf.unwrap();
        assert_eq!(restored.generation, Some(first));
        assert_ne!(restored.sync_epoch, next.sync_epoch);
        assert_ne!(restored.sync_epoch, original.sync_epoch);
        let opened = restored.open(&paths, store).unwrap();
        assert_eq!(
            serde_json::to_value(opened.shelf_status().unwrap()).unwrap()["works"],
            "0"
        );
        assert!(generation_path(&paths, second)
            .unwrap()
            .join("library.json")
            .is_file());
    }

    #[test]
    fn corrupt_or_unrelated_generations_cannot_change_the_selection() {
        let (_temp, paths, source) = fixture();
        let first = stage(&paths, &source).unwrap();
        activate(&paths, first).unwrap();
        let previous = fs::read(paths.config()).unwrap();
        let other = source.with_file_name("other");
        Library::create(&other).unwrap();
        let unrelated = stage(&paths, &other).unwrap();
        assert!(activate(&paths, unrelated).is_err());
        let broken = stage(&paths, &source).unwrap();
        fs::write(
            generation_path(&paths, broken).unwrap().join("library.db"),
            b"incomplete",
        )
        .unwrap();
        assert!(activate(&paths, broken).is_err());
        let unknown = Id::new(Uuid::now_v7()).unwrap();
        assert!(activate(&paths, unknown).is_err());
        assert_eq!(fs::read(paths.config()).unwrap(), previous);
    }

    #[test]
    fn activation_rejects_a_config_changed_during_preparation() {
        let (_temp, paths, source) = fixture();
        let generation = stage(&paths, &source).unwrap();
        let _lock = lock_server(&paths).unwrap();
        let error = activate_locked(&paths, generation, |_, _| {
            crate::server::update::write_update_settings(&paths, true, "01:30-02:30")
        })
        .unwrap_err();

        assert!(error.contains("確認中に設定が変更されました"));
        let config = load_config(&paths).unwrap();
        assert!(config.shelf.is_none());
        assert!(config.update.auto);
        assert_eq!(config.update.window, "01:30-02:30");
    }

    #[test]
    fn restoring_a_backup_keeps_the_replaced_shelf_and_the_backup() {
        let (_temp, paths, source) = fixture();
        activate(&paths, stage(&paths, &source).unwrap()).unwrap();
        let empty = load_config(&paths).unwrap().shelf.unwrap();
        // 作品の無いうちの写し。同じ日に控えを足しても、戻す元は消えない。
        let old = backup::before_restore(&paths, &empty).unwrap();
        add_work(&source);
        activate(&paths, stage(&paths, &source).unwrap()).unwrap();
        let served = load_config(&paths).unwrap().shelf.unwrap();
        let works = |root: &Path| {
            let copy = Library::open_backup(root).unwrap();
            let count: i64 = copy
                .reader()
                .unwrap()
                .query_row("SELECT count(*) FROM works", [], |row| row.get(0))
                .unwrap();
            count
        };
        assert_eq!(works(&served.root(&paths).unwrap()), 1);

        std::thread::sleep(std::time::Duration::from_millis(1_100));
        let running = lock_server(&paths).unwrap();
        assert!(restore(&paths, &old, false).is_err());
        drop(running);
        let name = PathBuf::from(old.file_name().unwrap());
        let restored = restore(&paths, &name, false).unwrap();
        let now = load_config(&paths).unwrap().shelf.unwrap();
        assert_ne!(now.sync_epoch, served.sync_epoch);
        assert_eq!(works(&now.root(&paths).unwrap()), 0);
        assert_eq!(works(&restored.kept.unwrap()), 1);
        assert!(old.exists());

        // 今の棚が壊れていて控えられないときは、断ってから進めるかを選ばせる。
        fs::write(now.root(&paths).unwrap().join("library.db"), b"broken").unwrap();
        let before = fs::read(paths.config()).unwrap();
        let error = restore(&paths, &old, false).err().unwrap();
        assert!(error.contains("--skip-backup"), "{error}");
        assert_eq!(fs::read(paths.config()).unwrap(), before);
        assert!(restore(&paths, &old, true).unwrap().kept.is_none());

        let other = source.with_file_name("other");
        Library::create(&other).unwrap();
        let error = restore(&paths, &other, true).err().unwrap();
        assert!(error.contains("別のライブラリ"), "{error}");
    }
}
