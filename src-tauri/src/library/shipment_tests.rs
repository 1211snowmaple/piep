use super::*;
use crate::library::{ReadingAnchor, ReadingLocation, WorkSave};
use std::fs;
use std::path::PathBuf;

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("piep-shipment-{}", LibraryId::now_v7()));
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn save(library: &Library, key: &str, text: &str) -> crate::library::CaptureResult {
    library
        .save_readable_work(
            WorkSave {
                request: LibraryId::now_v7(),
                provider: "pixiv",
                key,
                route: "test",
                data: &serde_json::json!({"detail":{"title":format!("題 {key}")},"text":text}),
                assets: vec![],
            },
            None,
        )
        .unwrap()
}

/// 送り手から、受け手が持っていない実体だけを受け取る（HTTP の代わり）。
fn receive(
    source: &Library,
    chunks: &[FileChunk],
    have: &[&ObjectStore],
    into: &ObjectStore,
) -> usize {
    let mut sent = 0;
    for chunk in chunks {
        if have.iter().any(|store| store.has_object(chunk.id).unwrap()) {
            continue;
        }
        let mut encoded = Vec::new();
        source.objects.export_chunk(chunk, &mut encoded).unwrap();
        into.import_chunk(chunk, std::io::Cursor::new(encoded))
            .unwrap();
        sent += 1;
    }
    sent
}

fn store(path: &Path) -> ObjectStore {
    fs::create_dir_all(path).unwrap();
    ObjectStore::open(path).unwrap()
}

#[test]
fn interrupted_publish_of_shipment_can_be_retried() {
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("source")).unwrap();
    save(&source, "1", "本文");
    let database = temp.0.join("shipment.db");
    let chunks = source.ship_snapshot(&database).unwrap();
    let received = store(&temp.0.join("received"));
    receive(&source, &chunks, &[], &received);
    let destination = temp.0.join("shipment");
    let assemble =
        || Library::assemble_shipment(&destination, &database, &[&received], None, source.id);

    crate::library::publish::tests::interrupt_next_publish(LIBRARY_MARKER);
    assert!(matches!(assemble(), Err(Error::Canceled)));
    assert!(!destination.exists());

    assert_eq!(assemble().unwrap().works, 1);
    let copy = Library::open_matching(&destination, source.id).unwrap();
    assert_eq!(copy.works(10).unwrap().len(), 1);
    copy.verify().unwrap();
}

#[test]
fn assembly_rejects_a_locked_received_database_while_it_is_still_locked() {
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("source")).unwrap();
    let database = temp.0.join("shipment.db");
    source.ship_snapshot(&database).unwrap();
    let received = store(&temp.0.join("received"));
    let destination = temp.0.join("shipment");
    let lock = Connection::open(&database).unwrap();
    lock.execute_batch("BEGIN EXCLUSIVE").unwrap();

    let (send, done) = std::sync::mpsc::channel();
    let outcome = std::thread::scope(|scope| {
        scope.spawn(|| {
            let result =
                Library::assemble_shipment(&destination, &database, &[&received], None, source.id);
            send.send(result).unwrap();
        });
        let outcome = done.recv_timeout(std::time::Duration::from_secs(15));
        // 失敗時も先に錠を解き、組み立てのスレッドを回収する。
        lock.execute_batch("ROLLBACK").unwrap();
        outcome
    });
    assert!(matches!(
        outcome.expect("台帳の錠を待ち続けています"),
        Err(Error::Busy)
    ));
    assert!(!destination.exists());
}

#[test]
fn reclaim_cannot_quarantine_objects_in_a_shipment_snapshot() {
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("source")).unwrap();
    let orphan = source
        .store_original(&b"unreferenced file".to_vec().into())
        .unwrap();
    let chunks = source.ship_snapshot(&temp.0.join("shipment.db")).unwrap();
    let chunk = &orphan.chunks[0];
    assert!(chunks.contains(chunk));

    let options = super::super::ReclaimOptions::default();
    let now = std::time::SystemTime::now() + options.grace * 2;
    source.reclaim_at(options, now).unwrap();
    source.objects.export_chunk(chunk, &mut Vec::new()).unwrap();
    drop(chunks);

    source.reclaim_at(options, now).unwrap();
    assert!(!source.objects.has_object(chunk.id).unwrap());
}

#[test]
fn a_shipment_becomes_a_verified_shelf_and_the_next_one_only_carries_new_objects() {
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("desktop")).unwrap();
    save(&source, "1", "一つめの本文");
    save(&source, "2", "二つめの本文");

    // 初回：全部の実体を受け取って組む。
    let first_db = temp.0.join("first.db");
    let chunks = source.ship_snapshot(&first_db).unwrap();
    assert!(!chunks.is_empty());
    assert!(
        source.ship_snapshot(&first_db).is_err(),
        "書きかけの写しに重ねない"
    );
    let received = store(&temp.0.join("in-1"));
    assert_eq!(receive(&source, &chunks, &[], &received), chunks.len());
    let served = temp.0.join("gen-1");
    let first_made =
        Library::assemble_shipment(&served, &first_db, &[&received], None, source.id).unwrap();
    assert_eq!(first_made.works, 2);
    // 初回は前に検査した棚が無いので、全部のファイルを読み直す。
    assert_eq!(first_made.read, first_made.files);
    let first = Library::open_matching(&served, source.id).unwrap();
    assert_eq!(first.works(10).unwrap().len(), 2);

    // 二回目：足した作品の実体だけを受け取り、ほかは配っている棚と共有する。
    save(&source, "3", "三つめの本文");
    let second_db = temp.0.join("second.db");
    let chunks = source.ship_snapshot(&second_db).unwrap();
    let received = store(&temp.0.join("in-2"));
    let sent = receive(&source, &chunks, &[&first.objects], &received);
    assert!(sent > 0 && sent < chunks.len(), "{sent} / {}", chunks.len());
    let next = temp.0.join("gen-2");
    let second_made =
        Library::assemble_shipment(&next, &second_db, &[&received], Some(&first), source.id)
            .unwrap();
    assert_eq!(second_made.works, 3);
    // 二回目は、新しく受け取った実体を含むファイルだけを読み直す。
    assert!(
        second_made.read > 0 && second_made.read < second_made.files,
        "{second_made:?}"
    );
    let second = Library::open_matching(&next, source.id).unwrap();
    assert_eq!(second.works(10).unwrap().len(), 3);
    second.verify().unwrap();
    // 前の写しはそのまま開ける（共有した実体を消していない）。
    first.verify().unwrap();
}

/// 配っている棚と同じ本文を読み直さなくても、台帳の行が変わっていれば見つける。
#[test]
fn records_that_differ_from_the_served_shelf_are_checked_even_when_no_file_changed() {
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("desktop")).unwrap();
    save(&source, "1", "本文");
    let served = ship(&temp, &source, "served", None);
    let empty = store(&temp.0.join("in"));
    let assemble = |name: &str, change: &str, table: &str| {
        let database = temp.0.join(format!("{name}.db"));
        source.ship_snapshot(&database).unwrap();
        let conn = Connection::open(&database).unwrap();
        // 書き換えを断る引き金を外して書き、元の台帳と同じ形に戻す。
        let triggers: Vec<(String, String)> = conn
            .prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name=?1")
            .unwrap()
            .query_map([table], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        for (trigger, _) in &triggers {
            conn.execute_batch(&format!("DROP TRIGGER {trigger}"))
                .unwrap();
        }
        assert_eq!(conn.execute(change, []).unwrap(), 1);
        for (_, sql) in &triggers {
            conn.execute_batch(sql).unwrap();
        }
        drop(conn);
        let shelf = temp.0.join(name);
        Library::assemble_shipment(&shelf, &database, &[&empty], Some(&served), source.id)
    };
    let unchanged = assemble(
        "same",
        "UPDATE body_text_stats SET text_length=text_length",
        "body_text_stats",
    )
    .unwrap();
    assert_eq!(unchanged.read, 0);
    let error = |result: Result<Assembled>| match result {
        Err(Error::Integrity(message)) => message,
        other => panic!("{other:?}"),
    };
    assert!(error(assemble(
        "length",
        "UPDATE body_text_stats SET text_length=text_length+1",
        "body_text_stats",
    ))
    .contains("文字数"));
    assert!(error(assemble(
        "input",
        "INSERT INTO acquisition_inputs(attempt_id,role,slot,file_id)
         SELECT attempt_id,'attachment','extra',file_id FROM acquisition_inputs WHERE role='raw'",
        "acquisition_inputs",
    ))
    .contains("取得の入力記録"));
}

#[test]
fn a_shipment_missing_an_object_or_from_another_shelf_is_not_published() {
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("desktop")).unwrap();
    save(&source, "1", "本文");
    let database = temp.0.join("ship.db");
    let chunks = source.ship_snapshot(&database).unwrap();
    let received = store(&temp.0.join("in"));
    receive(&source, &chunks[1..], &[], &received);
    let destination = temp.0.join("gen");
    assert!(
        Library::assemble_shipment(&destination, &database, &[&received], None, source.id).is_err()
    );
    assert!(!destination.exists());
    receive(&source, &chunks[..1], &[], &received);
    // 別の棚の ID では組まない。
    assert!(Library::assemble_shipment(
        &destination,
        &database,
        &[&received],
        None,
        LibraryId::now_v7()
    )
    .is_err());
    assert!(!destination.exists());
    // 途中の置き場を残さない。
    let leftovers: Vec<_> = fs::read_dir(&temp.0)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with(".piep-shipment-"))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
    Library::assemble_shipment(&destination, &database, &[&received], None, source.id).unwrap();
}

#[test]
fn positions_written_on_the_old_copy_after_shipping_move_to_the_new_copy() {
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("desktop")).unwrap();
    let paged = save(&source, "1", "一[newpage]二");
    let other = save(&source, "2", "本文");
    let ship = |name: &str, previous: Option<&Library>| {
        let database = temp.0.join(format!("{name}.db"));
        let chunks = source.ship_snapshot(&database).unwrap();
        let received = store(&temp.0.join(format!("in-{name}")));
        receive(
            &source,
            &chunks,
            &previous.map(|p| &p.objects).into_iter().collect::<Vec<_>>(),
            &received,
        );
        let destination = temp.0.join(name);
        Library::assemble_shipment(&destination, &database, &[&received], previous, source.id)
            .unwrap();
        Library::open_matching(&destination, source.id).unwrap()
    };
    let old = ship("old", None);
    let new = ship("new", Some(&old));
    // 新しい写しを作ったあとで、携帯が古い写しに書いた。
    let phone = LibraryId::now_v7();
    let at = |page| ReadingLocation::Source {
        snapshot: paged.snapshot_id,
        anchor: ReadingAnchor::Page {
            page,
            ratio_ppm: 0,
            line: None,
        },
    };
    old.set_reading_position(ReadingUpdate {
        request: LibraryId::now_v7(),
        work: paged.entity_id,
        user: source.id,
        device: phone,
        expected: 0,
        location: Some(at(1)),
        finished: false,
        reader_pages: Some(2),
    })
    .unwrap();
    assert_eq!(new.adopt_from_previous(&old).unwrap().positions, 1);
    let moved = new.reading_position(paged.entity_id, source.id).unwrap();
    assert_eq!(moved.location, Some(at(1)));
    assert_eq!(moved.device, Some(phone));
    // 二度目は何もしない。新しい写しで先頭に戻したら古い読書中を復活させない。
    assert_eq!(new.adopt_from_previous(&old).unwrap().positions, 0);
    std::thread::sleep(std::time::Duration::from_millis(5));
    new.set_reading_position(ReadingUpdate {
        request: LibraryId::now_v7(),
        work: paged.entity_id,
        user: source.id,
        device: phone,
        expected: moved.generation,
        location: Some(at(0)),
        finished: false,
        reader_pages: Some(2),
    })
    .unwrap();
    assert_eq!(new.adopt_from_previous(&old).unwrap().positions, 0);
    assert_eq!(
        new.reading_position(paged.entity_id, source.id)
            .unwrap()
            .location,
        None
    );
    let _ = other;
    new.verify().unwrap();
}

/// `source` の今の写しを `name` に組んで開く（前の写しの実体は共有する）。
fn ship(temp: &Temp, source: &Library, name: &str, previous: Option<&Library>) -> Library {
    let database = temp.0.join(format!("{name}.db"));
    let chunks = source.ship_snapshot(&database).unwrap();
    let received = store(&temp.0.join(format!("in-{name}")));
    receive(
        source,
        &chunks,
        &previous.map(|p| &p.objects).into_iter().collect::<Vec<_>>(),
        &received,
    );
    let destination = temp.0.join(name);
    Library::assemble_shipment(&destination, &database, &[&received], previous, source.id).unwrap();
    Library::open_matching(&destination, source.id).unwrap()
}

/// 写しの読書位置の書いた時刻を `at` にする（機械の時計がずれている代わり）。
fn backdate(copy: &Path, work: LibraryId, at: i64) {
    let conn = rusqlite::Connection::open(copy.join("library.db")).unwrap();
    assert_eq!(
        conn.execute(
            "UPDATE reading_positions SET updated_at=?1 WHERE work_id=?2",
            rusqlite::params![at, work.as_bytes().as_slice()],
        )
        .unwrap(),
        1
    );
}

#[test]
fn the_phone_wins_unless_the_desktop_changed_it_too_whatever_the_clocks_say() {
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("desktop")).unwrap();
    let paged = save(&source, "1", "一[newpage]二[newpage]三");
    let liked = save(&source, "2", "本文");
    let third = save(&source, "3", "本文");
    let owner = source.id;
    let (desktop, phone) = (LibraryId::now_v7(), LibraryId::now_v7());
    let at = |page| ReadingLocation::Source {
        snapshot: paged.snapshot_id,
        anchor: ReadingAnchor::Page {
            page,
            ratio_ppm: 0,
            line: None,
        },
    };
    let read = |library: &Library, device, page| {
        let expected = library
            .reading_position(paged.entity_id, owner)
            .unwrap()
            .generation;
        library
            .set_reading_position(ReadingUpdate {
                request: LibraryId::now_v7(),
                work: paged.entity_id,
                user: owner,
                device,
                expected,
                location: Some(at(page)),
                finished: false,
                reader_pages: Some(3),
            })
            .unwrap();
    };
    let like = |library: &Library, work, favorite| {
        let expected = library.user_state(work, owner).unwrap().generation;
        library
            .set_favorite(LibraryId::now_v7(), work, owner, expected, favorite)
            .unwrap();
    };
    read(&source, desktop, 2);
    let old = ship(&temp, &source, "old", None);
    let new = ship(&temp, &source, "new", Some(&old));

    // 送ったあと、時計の遅れた携帯が古い写しに書いた。デスクトップは変えていないので携帯の値にする。
    read(&old, phone, 1);
    backdate(&temp.0.join("old"), paged.entity_id, 1);
    like(&old, liked.entity_id, true);
    let before = new.outbox_sequence().unwrap();
    let carried = new.adopt_from_previous(&old).unwrap();
    assert_eq!((carried.positions, carried.favorites), (1, 1));
    let moved = new.reading_position(paged.entity_id, owner).unwrap();
    assert_eq!((moved.location, moved.device), (Some(at(1)), Some(phone)));
    assert!(new.user_state(liked.entity_id, owner).unwrap().favorite);
    // 写した変更は版 8 の要求で書き、この棚自身の変更には数えない。
    assert_eq!(adopted_request().as_bytes()[6] >> 4, 8);
    assert!(!new
        .changed_here_since(paged.entity_id, "reading_position", before)
        .unwrap());
    assert!(!new
        .changed_here_since(liked.entity_id, "user_state", before)
        .unwrap());
    assert!(new
        .changed_here_since(paged.entity_id, "reading_position", 0)
        .unwrap());

    // 両方で変えたら新しい時刻の読書中の消去を残す。お気に入りはデスクトップの値を残す。
    read(&source, desktop, 0);
    like(&source, third.entity_id, true);
    let newer = ship(&temp, &source, "newer", Some(&new));
    read(&new, phone, 2);
    backdate(&temp.0.join("new"), paged.entity_id, 1);
    like(&new, third.entity_id, true);
    like(&new, third.entity_id, false);
    // 前の写しに写してあった携帯のお気に入りも、デスクトップが取り込む前なら引き継ぐ。
    let carried = newer.adopt_from_previous(&new).unwrap();
    assert_eq!((carried.positions, carried.favorites), (0, 1));
    assert!(newer.user_state(liked.entity_id, owner).unwrap().favorite);
    assert_eq!(
        newer
            .reading_position(paged.entity_id, owner)
            .unwrap()
            .location,
        None
    );
    assert!(newer.user_state(third.entity_id, owner).unwrap().favorite);
    newer.verify().unwrap();
}

#[test]
fn watching_a_work_here_does_not_discard_the_favorite_from_the_phone() {
    use crate::library::UserStateChange;
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("desktop")).unwrap();
    let one = save(&source, "1", "本文").entity_id;
    let owner = source.id;
    let old = ship(&temp, &source, "old", None);
    let shipped = source.outbox_sequence().unwrap();
    let watch = |library: &Library, expected, watching| {
        library.set_user_state(
            LibraryId::now_v7(),
            one,
            owner,
            expected,
            UserStateChange {
                favorite: None,
                watching: Some(watching),
            },
        )
    };
    // 送ったあと、デスクトップは監視だけを、携帯はお気に入りだけを変えた。
    watch(&source, 0, true).unwrap();
    old.set_favorite(LibraryId::now_v7(), one, owner, 0, true)
        .unwrap();
    let new = ship(&temp, &source, "new", Some(&old));
    assert_eq!(new.adopt_from_previous(&old).unwrap().favorites, 1);
    let both = new.user_state(one, owner).unwrap();
    assert_eq!((both.favorite, both.watching), (true, true));
    // デスクトップが受け取るときも、自分で変えたとは数えない。
    assert!(!source
        .changed_here_since(one, "user_state", shipped)
        .unwrap());

    // 携帯が古い世代で送っても、その間に変わったのが監視だけなら通す。
    let phone = |library: &Library, expected, favorite| {
        library.set_favorite(LibraryId::now_v7(), one, owner, expected, favorite)
    };
    let state = phone(&source, 0, true).unwrap();
    assert_eq!(
        (state.favorite, state.watching, state.generation),
        (true, true, 2)
    );
    // お気に入りが変わっていれば断る。知らない先の世代も断る。
    for expected in [0, 1, 3] {
        assert!(matches!(
            phone(&source, expected, false),
            Err(Error::GenerationConflict { current: 2 })
        ));
    }
    // 監視の側も、お気に入りだけが変わっていたなら通す。
    assert!(!watch(&source, 1, false).unwrap().watching);
}

#[test]
fn works_saved_on_the_served_copy_survive_the_next_shipment() {
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("desktop")).unwrap();
    let one = save(&source, "1", "本文");
    let old = ship(&temp, &source, "old", None);
    assert_eq!(
        old.received_sequence().unwrap(),
        Some(source.outbox_sequence().unwrap())
    );
    assert_eq!(source.received_sequence().unwrap(), None);

    // 送り手は新しい作品を保存して送った。受け手はその間に、改稿と別の作品を保存し、
    // 携帯がその作品にお気に入りを付けた。
    save(&source, "2", "送り手の本文");
    let new = ship(&temp, &source, "new", Some(&old));
    let revised = save(&old, "1", "直された本文");
    let three = save(&old, "3", "受け手の本文");
    old.set_favorite(LibraryId::now_v7(), three.entity_id, source.id, 0, true)
        .unwrap();
    let carried = new.adopt_from_previous(&old).unwrap();
    assert_eq!((carried.captures.added, carried.captures.updated), (1, 1));
    assert_eq!(carried.favorites, 1);
    assert_eq!(new.works(10).unwrap().len(), 3);
    assert_eq!(
        new.current_snapshot(one.entity_id).unwrap(),
        revised.snapshot_id
    );
    new.verify().unwrap();
    // 途中で止まって、もう一度写しても増えない。
    assert_eq!(new.adopt_from_previous(&old).unwrap(), Carried::default());
    // 受け取った番号は、写した記録の分だけ動いたりしない。
    assert_eq!(
        new.received_sequence().unwrap(),
        Some(source.outbox_sequence().unwrap())
    );

    // サーバーの控えから戻しても、どこからが受け手の保存かは残る。
    let kept = temp.0.join("kept");
    new.backup(&kept).unwrap();
    let kept = Library::open_backup(&kept).unwrap();
    assert_eq!(
        kept.received_sequence().unwrap(),
        new.received_sequence().unwrap()
    );

    // 送り手が取り込まないまま次を送っても、もう一度引き継ぐ。
    let newer = ship(&temp, &source, "newer", Some(&new));
    let carried = newer.adopt_from_previous(&new).unwrap();
    assert_eq!((carried.captures.added, carried.captures.updated), (1, 1));
    assert_eq!(carried.favorites, 1);
    newer.verify().unwrap();
}

#[test]
fn works_the_sender_took_back_do_not_return_from_the_served_copy() {
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("desktop")).unwrap();
    save(&source, "1", "本文");
    // 作品 2 を保存する前の控え。
    source.backup(&temp.0.join("restored")).unwrap();
    save(&source, "2", "本文");
    let old = ship(&temp, &source, "old", None);
    let restored = Library::open(&temp.0.join("restored")).unwrap();
    let new = ship(&temp, &restored, "new", Some(&old));
    assert_eq!(new.adopt_from_previous(&old).unwrap(), Carried::default());
    assert_eq!(new.works(10).unwrap().len(), 1);
}
