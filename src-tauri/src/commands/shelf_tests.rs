use super::*;

struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        crate::search_engine::tantivy_index::release_runtime(&self.0.join("derived"));
        crate::search_engine::tantivy_index::release_runtime(
            &self.0.join("derived").join("history"),
        );
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp(name: &str) -> Temp {
    Temp(std::env::temp_dir().join(format!("piep-shelf-app-{name}-{}", LibraryId::now_v7())))
}

#[test]
fn a_missing_library_is_created_and_serves_nothing_until_asked() {
    let dir = temp("absent");
    let state = Shelf::default();
    assert_eq!(state.status(), ShelfState::Starting);
    assert!(state.library().is_err());
    assert_eq!(respond(&state, &"0".repeat(64)).status(), 503);
    assert_eq!(respond(&state, "/not-a-file").status(), 400);
    state.open(&dir.0).unwrap();
    assert_eq!(
        state.status(),
        ShelfState::Indexing {
            path: dir.0.clone()
        }
    );
    assert!(state.library().is_ok());
    assert_eq!(respond(&state, &"0".repeat(64)).status(), 404);
}

#[test]
fn an_existing_library_opens_indexes_and_serves_files_by_their_fingerprint() {
    let dir = temp("open");
    let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3];
    let stored = {
        let library = Library::create(&dir.0).unwrap();
        let file = library
            .store_original(&crate::library::CaptureSource::Bytes(png.to_vec()))
            .unwrap();
        file.id
    };
    let state = Shelf::default();
    state.open(&dir.0).unwrap();
    state.sync_index(&dir.0);
    assert_eq!(
        state.status(),
        ShelfState::Ready {
            path: dir.0.clone()
        }
    );
    let found = respond(&state, &format!("/{stored}"));
    assert_eq!(found.status(), 200);
    assert_eq!(found.body(), &png);
    assert_eq!(found.headers()["Content-Type"], "image/png");
    assert_eq!(respond(&state, &"0".repeat(64)).status(), 404);
    // 開いている棚は、ほかから開けない。
    assert!(Library::open(&dir.0).is_err());
}

#[test]
fn the_shelf_lives_inside_the_app_folder() {
    let app = Path::new("C:/Users/u/AppData/Roaming/io.github.example.piep");
    if std::env::var_os(DIR_ENV).is_none() {
        assert_eq!(library_dir(app), app.join(INSIDE_DIR));
    }
}

#[test]
fn a_neighbor_badge_tracks_the_shelf_position_for_the_current_text() {
    use crate::library::{Capture, EntityKind, ReadingAnchor, ReadingLocation, ReadingUpdate};

    let dir = temp("neighbor-reading");
    let library = Library::create(&dir.0).unwrap();
    let save = |body: &str| {
        library
            .capture(Capture {
                acquired_at: None,
                request_id: LibraryId::now_v7(),
                provider: "local".into(),
                external_key: "one".into(),
                kind: EntityKind::Work,
                route: "test".into(),
                raw: b"{}".to_vec().into(),
                metadata: Default::default(),
                field_states: Default::default(),
                body: Some(body.into()),
                media: vec![],
                attachments: vec![],
            })
            .unwrap()
    };
    let first = save("最初の本文");
    let card = || library.work_card(first.entity_id).unwrap();
    let device = LibraryId::now_v7();
    let write = |expected, finished| {
        library
            .set_reading_position(ReadingUpdate {
                request: LibraryId::now_v7(),
                work: first.entity_id,
                user: library.id,
                device,
                expected,
                location: Some(ReadingLocation::Source {
                    snapshot: first.snapshot_id,
                    anchor: ReadingAnchor::Page {
                        page: 0,
                        ratio_ppm: 500_000,
                        line: None,
                    },
                }),
                finished,
                reader_pages: Some(1),
            })
            .unwrap()
    };

    assert!(!neighbor_card(&library, &card()).unwrap().resumable);
    write(0, false);
    let view = serde_json::to_value(neighbor_card(&library, &card()).unwrap()).unwrap();
    assert_eq!(view["id"], first.entity_id.to_string());
    assert_eq!(view["resumable"], true);
    assert_eq!(view["reading"], "reading");
    write(1, true);
    assert!(!neighbor_card(&library, &card()).unwrap().resumable);
    write(2, false);
    let latest = save("改稿した本文");
    assert_eq!(card().snapshot_id, latest.snapshot_id);
    assert!(!neighbor_card(&library, &card()).unwrap().resumable);
}

#[test]
fn home_offers_part_read_works_by_recency_and_the_next_unread_episode() {
    use crate::library::{
        Capture, CollectionMember, CollectionSave, EntityKind, ReadingAnchor, ReadingLocation,
        ReadingUpdate, SourceBody,
    };
    let dir = temp("continue");
    let state = Shelf::default();
    state.open(&dir.0).unwrap();
    let library = state.library().unwrap();
    let saved: Vec<_> = (1..=4)
        .map(|number| {
            library
                .capture(Capture {
                    acquired_at: None,
                    request_id: LibraryId::now_v7(),
                    provider: "pixiv".into(),
                    external_key: number.to_string(),
                    kind: EntityKind::Work,
                    route: "test".into(),
                    raw: b"{}".to_vec().into(),
                    metadata: Default::default(),
                    field_states: Default::default(),
                    body: Some(SourceBody::PixivText(
                        "一ページ目[newpage]二ページ目".into(),
                    )),
                    media: vec![],
                    attachments: vec![],
                })
                .unwrap()
        })
        .collect();
    let collection = LibraryId::now_v7();
    library
        .save_collection(CollectionSave {
            request_id: LibraryId::now_v7(),
            id: collection,
            expected_generation: 0,
            title: "順番".into(),
            description: None,
            ordered: true,
            members: saved[..3]
                .iter()
                .map(|work| CollectionMember {
                    work_id: work.entity_id,
                    title_at_add: String::new(),
                    author_at_add: String::new(),
                    role: "main".into(),
                    added_by: "manual".into(),
                    pinned: false,
                    note: None,
                })
                .collect(),
        })
        .unwrap();
    let write = |index: usize, expected: i64, finished: bool| {
        library
            .set_reading_position(ReadingUpdate {
                request: LibraryId::now_v7(),
                work: saved[index].entity_id,
                user: library.id,
                device: LibraryId::now_v7(),
                expected,
                location: Some(ReadingLocation::Source {
                    snapshot: saved[index].snapshot_id,
                    anchor: ReadingAnchor::Page {
                        page: 1,
                        ratio_ppm: 500_000,
                        line: None,
                    },
                }),
                finished,
                reader_pages: Some(2),
            })
            .unwrap();
        // 書いた時刻の順を確かめるので、同じミリ秒に重ねない。
        std::thread::sleep(std::time::Duration::from_millis(5));
    };
    let shown = || -> Vec<_> {
        continue_reading(&state, &library, 4)
            .unwrap()
            .into_iter()
            .map(|row| (row.card.card.id, row.next_episode, row.progress))
            .collect()
    };
    assert!(shown().is_empty());
    write(3, 0, false);
    let part = Some(ReadingProgress {
        page: 2,
        pages: 2,
        ratio: 0.75,
    });
    assert_eq!(shown(), vec![(saved[3].entity_id, false, part)]);
    // 一話を読み終えると、まだ開いていない二話が先頭に出る。
    write(0, 0, true);
    assert_eq!(
        shown(),
        vec![
            (saved[1].entity_id, true, None),
            (saved[3].entity_id, false, part),
        ]
    );
    // 二話を読み始めたら読書中として一度だけ出る。
    write(1, 0, false);
    assert_eq!(
        shown(),
        vec![
            (saved[1].entity_id, false, part),
            (saved[3].entity_id, false, part),
        ]
    );
    // 束の中では、最後に触れた話が読書中ならそこから続ける。
    let group = |expected: Option<usize>, finished: usize| {
        let reading = library
            .group_reading(OrderKind::Collection, collection, library.id)
            .unwrap();
        assert_eq!((reading.total, reading.finished), (3, finished));
        assert_eq!(reading.next.map(|next| next.position), expected);
    };
    group(Some(2), 1);
    // 三話を先に読み終えても、読書中の二話が残っていればそこへ戻る。
    write(2, 0, true);
    group(Some(2), 2);
    // 最後の話まで読み終えたら、次の話は無い。
    write(1, 1, true);
    group(None, 3);
    assert_eq!(shown(), vec![(saved[3].entity_id, false, part)]);
}
