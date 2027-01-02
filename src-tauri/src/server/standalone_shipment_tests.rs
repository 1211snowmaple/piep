use super::*;
use crate::library::{ReadingAnchor, ReadingLocation, ReadingUpdate, WorkSave};
use crate::server::store::ServerStore;
use crate::server::tests::TestRoot;
use std::time::Duration;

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

/// デスクトップ版の代わりに、一つの写しを送り切る。送った実体（台帳の部分も含む）の数を返す。
fn ship(shipments: &ShelfShipments, desktop: &Library, scratch: &Path) -> usize {
    let name = uuid::Uuid::now_v7();
    let database = scratch.join(format!("{name}.db"));
    let chunks = desktop.ship_snapshot(&database).unwrap();
    let parts = ObjectStore::open(&scratch.join(format!("{name}-parts"))).unwrap();
    let file = parts.put_path(&database).unwrap();
    let opened = shipments.open(desktop.id).unwrap();
    let wires: Vec<WireChunk> = chunks
        .iter()
        .chain(&file.chunks)
        .map(|chunk| WireChunk {
            id: chunk.id.to_string(),
            length: chunk.length,
        })
        .collect();
    let needed = shipments.needed(&opened.shipment_id, &wires).unwrap();
    // 台帳の部分が届く前は確定できない。
    if file
        .chunks
        .iter()
        .any(|chunk| needed.contains(&chunk.id.to_string()))
    {
        assert!(matches!(
            shipments.commit(&opened.shipment_id, &file),
            Err(ShipError::Invalid(_))
        ));
    }
    let mut sent = std::collections::HashSet::new();
    for wire in wires.iter().filter(|wire| needed.contains(&wire.id)) {
        if !sent.insert(wire.id.clone()) {
            continue;
        }
        let chunk = wire.parse().unwrap();
        let mut encoded = Vec::new();
        if parts.has_object(chunk.id).unwrap() {
            parts.export_chunk(&chunk, &mut encoded).unwrap();
        } else {
            desktop.objects.export_chunk(&chunk, &mut encoded).unwrap();
        }
        shipments
            .put_chunk(&opened.shipment_id, wire, &encoded)
            .unwrap();
    }
    // 全体のハッシュが合わない並びは断る。
    let mut wrong = file.clone();
    wrong.id = chunks.first().map_or(file.chunks[0].id, |chunk| chunk.id);
    assert!(matches!(
        shipments.commit(&opened.shipment_id, &wrong),
        Err(ShipError::Invalid(_))
    ));
    assert_eq!(
        shipments.commit(&opened.shipment_id, &file).unwrap().state,
        "assembling"
    );
    wait_until_ready(shipments);
    sent.len()
}

fn wait_until_ready(shipments: &ShelfShipments) {
    for _ in 0..600 {
        let status = shipments.status();
        if status.state != "assembling" {
            assert_eq!(status.state, "ready", "{status:?}");
            assert_eq!(status.restarting, Some(false));
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    panic!("棚を組み終えません");
}

#[test]
fn reuses_every_store_reported_by_needed_for_assets_and_database() {
    let temp = TestRoot::created("shipment-shared-chunks");
    let paths = paths_with_config(&temp.0);
    let desktop = Library::create(&temp.0.join("desktop")).unwrap();
    save(&desktop, "1", "初めの本文");
    ship(&ShelfShipments::new(paths.clone(), None), &desktop, &temp.0);
    apply_pending(&paths);
    let config = load_config(&paths).unwrap().shelf.unwrap();
    let served = Arc::new(Library::open(&config.root(&paths).unwrap()).unwrap());

    save(&desktop, "2", "次の本文");
    let database_path = temp.0.join("next.db");
    let assets = desktop.ship_snapshot(&database_path).unwrap();
    let outgoing = ObjectStore::open(&temp.0.join("outgoing")).unwrap();
    let database = outgoing.put_path(&database_path).unwrap();
    let parts = database_parts(&paths).unwrap();

    // 台帳と作品の実体は保存場所が違っても、識別子が同じなら中身も同じ。
    for chunk in &database.chunks {
        served.objects.adopt_chunk(&outgoing, chunk).unwrap();
    }
    let asset = assets
        .iter()
        .find(|chunk| {
            !served.objects.has_object(chunk.id).unwrap() && !parts.has_object(chunk.id).unwrap()
        })
        .unwrap();
    parts.adopt_chunk(&desktop.objects, asset).unwrap();

    let receiver = ShelfShipments::new(paths, Some(served));
    let id = receiver.open(desktop.id).unwrap().shipment_id;
    let wires: Vec<WireChunk> = assets
        .iter()
        .chain(&database.chunks)
        .map(|chunk| WireChunk {
            id: chunk.id.to_string(),
            length: chunk.length,
        })
        .collect();
    let needed = receiver.needed(&id, &wires).unwrap();
    assert!(!needed.contains(&asset.id.to_string()));
    assert!(database
        .chunks
        .iter()
        .all(|chunk| !needed.contains(&chunk.id.to_string())));
    for wire in wires.iter().filter(|wire| needed.contains(&wire.id)) {
        let mut encoded = Vec::new();
        desktop
            .objects
            .export_chunk(&wire.parse().unwrap(), &mut encoded)
            .unwrap();
        receiver.put_chunk(&id, wire, &encoded).unwrap();
    }
    receiver.commit(&id, &database).unwrap();
    wait_until_ready(&receiver);
}

#[test]
fn requests_and_replaces_damaged_chunks_during_a_second_send() {
    fn damage(store: &Path, chunk: &FileChunk) {
        let name = chunk.id.to_string();
        fs::write(store.join(&name[..2]).join(format!("{name}.obj")), b"bad").unwrap();
    }

    let temp = TestRoot::created("shipment-corruption");
    let paths = paths_with_config(&temp.0);
    let desktop = Library::create(&temp.0.join("desktop")).unwrap();
    save(&desktop, "1", "再送する本文");
    ship(&ShelfShipments::new(paths.clone(), None), &desktop, &temp.0);
    apply_pending(&paths);
    let config = load_config(&paths).unwrap().shelf.unwrap();
    let served_root = config.root(&paths).unwrap();
    let served = Arc::new(Library::open(&served_root).unwrap());

    let database_path = temp.0.join("retry.db");
    let objects = desktop.ship_snapshot(&database_path).unwrap();
    let outgoing = ObjectStore::open(&temp.0.join("outgoing")).unwrap();
    let database = outgoing.put_path(&database_path).unwrap();
    let parts = database_parts(&paths).unwrap();
    let database_chunk = &database.chunks[0];
    parts.adopt_chunk(&outgoing, database_chunk).unwrap();
    damage(&paths.root.join(DATABASE_PARTS), database_chunk);
    damage(&served_root.join("objects/v1"), &objects[0]);

    let receiver = ShelfShipments::new(paths, Some(served));
    let id = receiver.open(desktop.id).unwrap().shipment_id;
    let wires: Vec<WireChunk> = objects
        .iter()
        .chain(&database.chunks)
        .map(|chunk| WireChunk {
            id: chunk.id.to_string(),
            length: chunk.length,
        })
        .collect();
    let needed = receiver.needed(&id, &wires).unwrap();
    assert!(needed.contains(&objects[0].id.to_string()));
    assert!(needed.contains(&database_chunk.id.to_string()));
    for wire in wires.iter().filter(|wire| needed.contains(&wire.id)) {
        let chunk = wire.parse().unwrap();
        let mut encoded = Vec::new();
        if outgoing.has_object(chunk.id).unwrap() {
            outgoing.export_chunk(&chunk, &mut encoded).unwrap();
        } else {
            desktop.objects.export_chunk(&chunk, &mut encoded).unwrap();
        }
        receiver.put_chunk(&id, wire, &encoded).unwrap();
    }
    receiver.commit(&id, &database).unwrap();
    wait_until_ready(&receiver);
    assert!(matches!(
        parts.chunk_state(database_chunk).unwrap(),
        ChunkState::Verified
    ));
}

/// 配っている棚の実体は、ふだんは台帳の記録と長さだけを照らし、中身は送信ごとに一部を読む。
#[test]
fn served_chunks_are_reread_in_slices_and_truncation_is_always_found() {
    let temp = TestRoot::created("shipment-slices");
    let paths = paths_with_config(&temp.0);
    let desktop = Library::create(&temp.0.join("desktop")).unwrap();
    save(&desktop, "1", "配っている本文");
    ship(&ShelfShipments::new(paths.clone(), None), &desktop, &temp.0);
    apply_pending(&paths);
    let config = load_config(&paths).unwrap().shelf.unwrap();
    let served_root = config.root(&paths).unwrap();
    let served = Arc::new(Library::open(&served_root).unwrap());
    let objects = desktop.ship_snapshot(&temp.0.join("next.db")).unwrap();
    let chunk = &objects[0];
    let name = chunk.id.to_string();
    let file = served_root
        .join("objects/v1")
        .join(&name[..2])
        .join(format!("{name}.obj"));
    // 長さを変えずに、中身の最後の 1 バイトだけを化けさせる。
    let mut bytes = fs::read(&file).unwrap();
    *bytes.last_mut().unwrap() ^= 1;
    fs::write(&file, &bytes).unwrap();

    let receiver = ShelfShipments::new(paths.clone(), Some(served));
    let wire = [WireChunk {
        id: name.clone(),
        length: chunk.length,
    }];
    let needed_in = |slice: u8| {
        let mut id = *uuid::Uuid::now_v7().as_bytes();
        id[15] = slice;
        let id = uuid::Uuid::from_bytes(id).to_string();
        fs::create_dir_all(incoming(&paths).join(&id).join("objects")).unwrap();
        fs::write(
            incoming(&paths).join(CURRENT),
            serde_json::to_vec(&Current {
                id: id.clone(),
                library_id: desktop.id,
            })
            .unwrap(),
        )
        .unwrap();
        receiver.needed(&id, &wire).unwrap()
    };
    let slice = chunk.id.0[0] % 64;
    assert_eq!(needed_in(slice), std::slice::from_ref(&name));
    let other = (slice + 1) % 64;
    assert!(needed_in(other).is_empty());

    bytes.pop();
    fs::write(&file, &bytes).unwrap();
    assert_eq!(needed_in(other), std::slice::from_ref(&name));
    fs::remove_file(&file).unwrap();
    assert_eq!(needed_in(other), [name]);
}

/// 棚全体の写しを配っているサーバーへ、変更の少ない台帳を送り直す時間を測る。写しの実体は
/// 書き換えず、同じボリュームに作るサーバーの置き場からハードリンクで共有する。
#[test]
#[ignore = "再送の照合と組み立てを測る（PIEP_RESEND_PROBE に棚の写し、PIEP_SHIP_SERVER に同じボリュームの置き場を指定し --ignored --nocapture で実行）"]
fn probe_resending_a_whole_shelf() {
    use std::time::Instant;

    /// 段階ごとの時間は、棚の側の記録で見る。
    struct Print;
    impl log::Log for Print {
        fn enabled(&self, _: &log::Metadata) -> bool {
            true
        }
        fn log(&self, record: &log::Record) {
            println!("  {}", record.args());
        }
        fn flush(&self) {}
    }

    /// 直す前の手順は遅いので、この数に 1 つを抜き出して測る。
    const SAMPLE: usize = 400;
    let Some(probe) = std::env::var_os("PIEP_RESEND_PROBE").map(PathBuf::from) else {
        return;
    };
    if log::set_logger(&Print).is_ok() {
        log::set_max_level(log::LevelFilter::Info);
    }
    let root = PathBuf::from(std::env::var_os("PIEP_SHIP_SERVER").unwrap()).join(format!(
        "r{}",
        &uuid::Uuid::now_v7().simple().to_string()[24..]
    ));
    let paths = paths_with_config(&root);
    let served = Arc::new(Library::open(&probe).unwrap());
    let library_id = served.id;
    let database_path = root.join("next.db");
    let started = Instant::now();
    let objects = served.ship_snapshot(&database_path).unwrap();
    println!("snapshot={:?} chunks={}", started.elapsed(), objects.len());
    let database = ObjectStore::plan(fs::File::open(&database_path).unwrap()).unwrap();

    let sample: Vec<&FileChunk> = objects.iter().step_by(SAMPLE).collect();
    let started = Instant::now();
    for chunk in &sample {
        assert!(matches!(
            served.objects.inspect_chunk(chunk).unwrap(),
            ChunkState::Verified
        ));
    }
    println!(
        "old needed: sample={} {:?}",
        sample.len(),
        started.elapsed()
    );
    let old = ObjectStore::open(&root.join("old")).unwrap();
    let started = Instant::now();
    for chunk in &sample {
        old.adopt_chunk(&served.objects, chunk).unwrap();
    }
    println!("old link: sample={} {:?}", sample.len(), started.elapsed());

    let receiver = ShelfShipments::new(paths.clone(), Some(served));
    let id = receiver.open(library_id).unwrap().shipment_id;
    let wires: Vec<WireChunk> = objects
        .iter()
        .chain(&database.chunks)
        .map(|chunk| WireChunk {
            id: chunk.id.to_string(),
            length: chunk.length,
        })
        .collect();
    let started = Instant::now();
    let mut needed = Vec::new();
    for batch in wires.chunks(MAX_QUERY_CHUNKS) {
        needed.extend(receiver.needed(&id, batch).unwrap());
    }
    println!("new needed: {:?} asked={}", started.elapsed(), needed.len());
    let outgoing = ObjectStore::open(&root.join("outgoing")).unwrap();
    outgoing.put_path(&database_path).unwrap();
    for wire in wires.iter().filter(|wire| needed.contains(&wire.id)) {
        let mut encoded = Vec::new();
        outgoing
            .export_chunk(&wire.parse().unwrap(), &mut encoded)
            .unwrap();
        receiver.put_chunk(&id, wire, &encoded).unwrap();
    }
    let started = Instant::now();
    receiver.commit(&id, &database).unwrap();
    println!("commit accepted: {:?}", started.elapsed());
    while receiver.status().state == "assembling" {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    println!("assembled: {:?} {:?}", started.elapsed(), receiver.status());
    assert_eq!(receiver.status().state, "ready");
    drop(receiver);
    let started = Instant::now();
    apply_pending(&paths);
    println!("published: {:?}", started.elapsed());
    let started = Instant::now();
    fs::remove_dir_all(&root).unwrap();
    println!("removed one generation: {:?}", started.elapsed());
}

fn paths_with_config(root: &Path) -> ServerPaths {
    let paths = ServerPaths::new(&root.join("server")).unwrap();
    fs::create_dir_all(paths.state()).unwrap();
    fs::write(paths.config(), "# 設定を保つ\n[update]\nauto = false\n").unwrap();
    paths
}

async fn interrupted_desktop_upload(cancel: bool) {
    use crate::server::sync_send::{ClientCache, RemoteServer, SendHandle, CANCELED};
    use axum::{http::StatusCode, routing, Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};

    let temp = TestRoot::created("interrupted");
    let library = Arc::new(Library::create(&temp.0.join("desktop")).unwrap());
    for n in 1..=12 {
        save(&library, &n.to_string(), &format!("本文 {n}"));
    }
    let outgoing = temp.0.join("outgoing");
    let count = Arc::new(AtomicUsize::new(0));
    let uploads = Arc::clone(&count);
    let handle = SendHandle::new();
    let cancel_send = handle.clone();
    let snapshot = outgoing.join("library.db");
    let router = Router::new()
        .route(
            "/api/admin/shelf/shipments",
            routing::get(|| async {
                Json(ShipmentStatus {
                    schema: Some(crate::library::schema::VERSION),
                    publication_by_id: true,
                    ..Default::default()
                })
            })
            .post(|| async {
                Json(Opened {
                    shipment_id: "test".into(),
                    resumed: false,
                })
            }),
        )
        .route(
            "/api/admin/shelf/shipments/test/needed",
            routing::post(|Json(body): Json<serde_json::Value>| async move {
                let chunks = body["chunks"].as_array().unwrap();
                assert!(chunks.len() > 4);
                let needed: Vec<_> = chunks.iter().map(|chunk| &chunk["id"]).collect();
                Json(serde_json::json!({ "needed": needed }))
            }),
        )
        .route(
            "/api/admin/shelf/shipments/test/chunks/{id}",
            routing::put(move || {
                let uploads = Arc::clone(&uploads);
                let cancel_send = cancel_send.clone();
                let snapshot = snapshot.clone();
                async move {
                    assert!(snapshot.is_file());
                    uploads.fetch_add(1, Ordering::Relaxed);
                    if cancel {
                        cancel_send.cancel();
                        std::future::pending::<()>().await;
                    }
                    StatusCode::UNAUTHORIZED
                }
            }),
        );
    let clients = ClientCache::default();
    let remote = RemoteServer {
        url: crate::server::tests::spawn_plain(router),
        fingerprint: None,
    };
    let result = tokio::time::timeout(
        crate::server::tests::HANG_LIMIT,
        crate::server::shelf_send::send_shelf(
            &clients, &remote, "test", library, &outgoing, &handle,
        ),
    )
    .await;
    let requests = count.load(Ordering::Relaxed);
    assert!(
        (1..=4).contains(&requests) && !outgoing.exists(),
        "実体の要求数: {requests}、写しの残存: {}",
        outgoing.exists(),
    );
    let expected = if cancel {
        CANCELED
    } else {
        "サーバーに登録が残っていません。登録し直してください"
    };
    assert_eq!(result.expect("送信をすぐに終える").unwrap_err(), expected);
}

#[tokio::test]
async fn desktop_upload_stops_after_the_first_fatal_failure_and_removes_the_snapshot() {
    interrupted_desktop_upload(false).await;
}

#[tokio::test]
async fn canceling_a_desktop_upload_removes_the_snapshot() {
    interrupted_desktop_upload(true).await;
}

#[test]
fn a_shipped_shelf_is_served_after_restart_and_keeps_what_the_phone_wrote_on_the_old_copy() {
    let temp = TestRoot::created("v2-shipment");
    let paths = paths_with_config(&temp.0);
    let desktop = Library::create(&temp.0.join("desktop")).unwrap();
    let paged = save(&desktop, "1", "一[newpage]二");
    save(&desktop, "2", "本文");

    // 初回：配っている棚が無いので全部の実体を送る。起動のときに配る棚になる。
    let first = ShelfShipments::new(paths.clone(), None);
    let sent = ship(&first, &desktop, &temp.0);
    assert!(sent > 0);
    let first_id = first.status().shipment_id.unwrap();
    assert_eq!(
        first.result(&first_id).unwrap().state,
        PublicationState::Pending { restarting: false }
    );
    assert!(matches!(
        first.open(desktop.id),
        Err(ShipError::Conflict(_))
    ));
    apply_pending(&paths);
    let config = load_config(&paths).unwrap().shelf.unwrap();
    assert_eq!(config.library_id.get(), desktop.id);
    let first_generation = config.generation.unwrap();
    assert!(fs::read_to_string(paths.config())
        .unwrap()
        .contains("# 設定を保つ"));
    let store = Arc::new(ServerStore::open(&paths.store()).unwrap());
    let served = config.open(&paths, Arc::clone(&store)).unwrap();
    assert_eq!(
        serde_json::to_value(served.shelf_status().unwrap()).unwrap()["works"],
        "2"
    );

    // 二回目：足した作品の実体だけを送る。送ったあと、携帯が配っている棚に書いた。
    save(&desktop, "3", "三つめ");
    let second = ShelfShipments::new(paths.clone(), Some(Arc::clone(served.library())));
    let first_result = PublicationState::Published(PublishedShelf {
        sync_epoch: config.sync_epoch,
        works: 2,
    });
    assert_eq!(second.result(&first_id).unwrap().state, first_result);
    let sent_again = ship(&second, &desktop, &temp.0);
    assert!(sent_again > 0 && sent_again < sent + 3, "{sent_again}");
    let second_id = second.status().shipment_id.unwrap();
    assert_ne!(second_id, first_id);
    assert_eq!(second.result(&first_id).unwrap().state, first_result);
    assert_eq!(
        second.result(&second_id).unwrap().state,
        PublicationState::Pending { restarting: false }
    );
    let phone = LibraryId::now_v7();
    let at = ReadingLocation::Source {
        snapshot: paged.snapshot_id,
        anchor: ReadingAnchor::Page {
            page: 1,
            ratio_ppm: 0,
            line: None,
        },
    };
    served
        .library()
        .set_reading_position(ReadingUpdate {
            request: LibraryId::now_v7(),
            work: paged.entity_id,
            user: desktop.id,
            device: phone,
            expected: 0,
            location: Some(at.clone()),
            finished: false,
            reader_pages: Some(2),
        })
        .unwrap();
    drop(second);
    drop(served);
    apply_pending(&paths);
    let config = load_config(&paths).unwrap().shelf.unwrap();
    assert_ne!(config.generation, Some(first_generation));
    let served = config.open(&paths, Arc::clone(&store)).unwrap();
    assert_eq!(
        serde_json::to_value(served.shelf_status().unwrap()).unwrap()["works"],
        "3"
    );
    let moved = served
        .library()
        .reading_position(paged.entity_id, desktop.id)
        .unwrap();
    assert_eq!(moved.location, Some(at));
    assert_eq!(moved.device, Some(phone));
    // 前の世代は残る（戻せる）。予約は一度きり。
    assert_eq!(fs::read_dir(generations(&paths)).unwrap().count(), 2);
    assert!(!paths.root.join(PENDING).exists());
    assert!(!incoming(&paths).exists());
    drop(served);

    // 三回目のあと、二つ前の世代は消える。
    let served = config.open(&paths, Arc::clone(&store)).unwrap();
    let third = ShelfShipments::new(paths.clone(), Some(Arc::clone(served.library())));
    ship(&third, &desktop, &temp.0);
    drop(third);
    drop(served);
    apply_pending(&paths);
    // 片付けは配り始めを待たせずに別のスレッドで進む。
    let first_root = generations(&paths).join(first_generation.get().to_string());
    for _ in 0..200 {
        if !first_root.exists() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(!first_root.exists());
    assert_eq!(fs::read_dir(generations(&paths)).unwrap().count(), 2);
    let restarted = ShelfShipments::new(paths.clone(), None);
    assert_eq!(restarted.result(&first_id).unwrap().state, first_result);
    // 台帳の部分は、最後に組んだ台帳のもの（小さな台帳なので一つ）だけが残る。
    let parts = ObjectStore::open(&paths.root.join(DATABASE_PARTS)).unwrap();
    assert_eq!(parts.listing().unwrap().len(), 1);
}

#[test]
fn an_interrupted_swap_keeps_phone_changes_after_restart() {
    for stop_at in [
        SwapStage::AfterActivation,
        SwapStage::BeforeAdoption,
        SwapStage::AfterAdoption,
    ] {
        let temp = TestRoot::created("v2-shipment-restart");
        let paths = paths_with_config(&temp.0);
        let desktop = Library::create(&temp.0.join("desktop")).unwrap();
        let work = save(&desktop, "1", "一[newpage]二");
        ship(&ShelfShipments::new(paths.clone(), None), &desktop, &temp.0);
        apply_pending(&paths);
        let before = load_config(&paths).unwrap().shelf.unwrap();
        let old = Arc::new(Library::open(&before.root(&paths).unwrap()).unwrap());
        let shipments = ShelfShipments::new(paths.clone(), Some(Arc::clone(&old)));
        ship(&shipments, &desktop, &temp.0);
        let target = shipments.status().generation.unwrap();
        let shipment_id = shipments.status().shipment_id.unwrap();
        let phone = LibraryId::now_v7();
        let location = ReadingLocation::Source {
            snapshot: work.snapshot_id,
            anchor: ReadingAnchor::Page {
                page: 1,
                ratio_ppm: 0,
                line: None,
            },
        };
        old.set_reading_position(ReadingUpdate {
            request: LibraryId::now_v7(),
            work: work.entity_id,
            user: desktop.id,
            device: phone,
            expected: 0,
            location: Some(location.clone()),
            finished: false,
            reader_pages: Some(2),
        })
        .unwrap();
        let favorite = old.user_state(work.entity_id, desktop.id).unwrap();
        old.set_favorite(
            LibraryId::now_v7(),
            work.entity_id,
            desktop.id,
            favorite.generation,
            true,
        )
        .unwrap();
        // 前の棚をまだ開いているときは引き継げない。配信設定と予約を保って再試行する。
        let error = apply_pending_with(&paths, |_| {}).unwrap_err();
        assert!(error.starts_with("前のライブラリを開けません"), "{error}");
        assert_eq!(
            shipments.result(&shipment_id).unwrap().state,
            PublicationState::Pending { restarting: false }
        );
        let unchanged = load_config(&paths).unwrap().shelf.unwrap();
        assert_eq!(unchanged.generation, before.generation);
        assert_eq!(unchanged.sync_epoch, before.sync_epoch);
        drop(shipments);
        drop(old);

        let pending = read_pending(&paths).unwrap().unwrap();
        assert_eq!(pending.library_id, desktop.id);
        assert_eq!(
            pending.previous,
            ShelfSource::Generation(before.generation.unwrap())
        );
        assert_eq!(pending.next_generation, target);
        // 手動で先に配ると引き継げなくなるため、予約した世代の選択は起動時に任せる。
        assert!(super::super::generations::activate(&paths, target).is_err());

        // 停止点で処理を打ち切り、ディスクに残った記録だけで起動し直す。
        let interrupted = std::panic::catch_unwind(|| {
            apply_pending_with(&paths, |stage| {
                if stage == stop_at {
                    std::panic::panic_any(stage);
                }
            })
            .unwrap();
        })
        .unwrap_err();
        assert_eq!(interrupted.downcast_ref::<SwapStage>(), Some(&stop_at));
        assert!(paths.root.join(PENDING).is_file());
        let interrupted_config = load_config(&paths).unwrap().shelf.unwrap();
        apply_pending(&paths);

        let after = load_config(&paths).unwrap().shelf.unwrap();
        assert_eq!(after.generation, Some(target));
        assert_ne!(after.sync_epoch, before.sync_epoch);
        assert_eq!(
            ShelfShipments::new(paths.clone(), None)
                .result(&shipment_id)
                .unwrap()
                .state,
            PublicationState::Published(PublishedShelf {
                sync_epoch: after.sync_epoch,
                works: 1
            })
        );
        let new = Library::open(&after.root(&paths).unwrap()).unwrap();
        let moved = new.reading_position(work.entity_id, desktop.id).unwrap();
        assert_eq!(moved.location, Some(location), "{stop_at:?}");
        assert_eq!(moved.device, Some(phone));
        let favorite = new.user_state(work.entity_id, desktop.id).unwrap();
        assert!(favorite.favorite, "{stop_at:?}");
        assert_eq!(moved.generation, 1);
        assert_eq!(favorite.generation, 1);
        if stop_at == SwapStage::AfterActivation {
            assert_eq!(after.sync_epoch, interrupted_config.sync_epoch);
        } else {
            assert_eq!(interrupted_config.generation, before.generation);
            assert_eq!(interrupted_config.sync_epoch, before.sync_epoch);
        }
        assert!(before.root(&paths).unwrap().is_dir());
        assert!(!paths.root.join(PENDING).exists());
    }
}

#[test]
fn a_shelf_holding_an_empty_file_ships() {
    let temp = TestRoot::created("v2-shipment-empty");
    let paths = paths_with_config(&temp.0);
    let desktop = Library::create(&temp.0.join("desktop")).unwrap();
    let staged = temp.0.join("staged");
    fs::create_dir_all(&staged).unwrap();
    let empty = staged.join("empty.txt");
    fs::write(&empty, b"").unwrap();
    desktop
        .save_readable_work(
            WorkSave {
                request: LibraryId::now_v7(),
                provider: "pixiv",
                key: "1",
                route: "test",
                data: &serde_json::json!({"detail":{"title":"題"},"text":"本文"}),
                assets: vec![crate::library::StagedAsset {
                    role: "file".into(),
                    name: "empty.txt".into(),
                    path: empty,
                    url: None,
                    mime_type: Some("text/plain".into()),
                }],
            },
            None,
        )
        .unwrap();
    // 実際の棚にも空のファイルがあり、長さ 0 の実体を断って送れなかった。
    let snapshot = temp.0.join("check.db");
    let chunks = desktop.ship_snapshot(&snapshot).unwrap();
    assert!(chunks.iter().any(|chunk| chunk.length == 0));
    let shipments = ShelfShipments::new(paths.clone(), None);
    ship(&shipments, &desktop, &temp.0);
    apply_pending(&paths);
    let config = load_config(&paths).unwrap().shelf.unwrap();
    let store = Arc::new(ServerStore::open(&paths.store()).unwrap());
    let served = config.open(&paths, store).unwrap();
    assert_eq!(
        serde_json::to_value(served.shelf_status().unwrap()).unwrap()["works"],
        "1"
    );
}

#[test]
fn a_shipment_from_another_shelf_is_refused_and_an_interrupted_one_resumes() {
    let temp = TestRoot::created("v2-shipment-refuse");
    let paths = paths_with_config(&temp.0);
    let desktop = Library::create(&temp.0.join("desktop")).unwrap();
    save(&desktop, "1", "本文");
    let shipments = ShelfShipments::new(paths.clone(), None);
    ship(&shipments, &desktop, &temp.0);
    apply_pending(&paths);

    let other = Library::create(&temp.0.join("other")).unwrap();
    let shipments = ShelfShipments::new(paths.clone(), None);
    assert!(matches!(
        shipments.open(other.id),
        Err(ShipError::Conflict(_))
    ));
    // 途中で切れた受け取りは、同じ棚なら続きから（受け取った実体は残る）。
    let opened = shipments.open(desktop.id).unwrap();
    assert!(shipments.busy());
    let (chunk, body) = piep_storage::encode_chunk(b"received before disconnect").unwrap();
    let wire = WireChunk {
        id: chunk.id.to_string(),
        length: chunk.length,
    };
    shipments
        .put_chunk(&opened.shipment_id, &wire, &body)
        .unwrap();
    assert_eq!(
        shipments.status_at(Instant::now() + RECEIVING_IDLE).state,
        "paused"
    );
    let again = ShelfShipments::new(paths.clone(), None);
    assert!(!again.busy());
    assert_eq!(again.status().state, "paused");
    let resumed = again.open(desktop.id).unwrap();
    assert!(resumed.resumed);
    assert_eq!(resumed.shipment_id, opened.shipment_id);
    assert!(again.busy());
    assert!(again
        .needed(&resumed.shipment_id, &[wire])
        .unwrap()
        .is_empty());
    // 知らない受け取り・崩れた識別子は断る。
    assert!(matches!(
        again.needed("nope", &[]),
        Err(ShipError::NotFound)
    ));
    assert!(matches!(
        again.needed(
            &resumed.shipment_id,
            &[WireChunk {
                id: "AB".into(),
                length: 1
            }]
        ),
        Err(ShipError::Invalid(_))
    ));
}

#[test]
fn an_interrupted_assembly_is_rejected_and_its_id_cannot_be_reused() {
    let temp = TestRoot::created("v2-shipment-interrupted");
    let paths = paths_with_config(&temp.0);
    let library_id = LibraryId::now_v7();
    let receiver = ShelfShipments::new(paths.clone(), None);
    let id = receiver.open(library_id).unwrap().shipment_id;
    write_result(&paths, &id, &PublicationState::Assembling).unwrap();
    drop(receiver);

    apply_pending(&paths);
    let restarted = ShelfShipments::new(paths, None);
    assert_ne!(restarted.open(library_id).unwrap().shipment_id, id);
    assert_eq!(
        restarted.result(&id).unwrap().state,
        PublicationState::Rejected {
            reason: Rejection::Interrupted
        }
    );
}

#[cfg(windows)]
#[test]
fn a_locked_leftover_from_an_old_shipment_does_not_block_a_new_one() {
    use std::os::windows::fs::OpenOptionsExt;

    let temp = TestRoot::created("v2-shipment-locked-leftover");
    let paths = paths_with_config(&temp.0);
    let receiver = ShelfShipments::new(paths.clone(), None);
    let library_id = LibraryId::now_v7();
    let first = receiver.open(library_id).unwrap().shipment_id;
    let locked = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(receiver.dir(&first).join("locked"))
        .unwrap();
    reject(&paths, &first, Rejection::Interrupted).unwrap();

    let second = receiver.open(library_id).unwrap();
    assert!(!second.resumed);
    assert_ne!(second.shipment_id, first);
    assert!(receiver.dir(&first).exists());
    assert!(matches!(receiver.require(&first), Err(ShipError::NotFound)));
    assert!(receiver.require(&second.shipment_id).is_ok());
    drop(locked);

    reject(&paths, &second.shipment_id, Rejection::Interrupted).unwrap();
    let third = receiver.open(library_id).unwrap();
    for _ in 0..300 {
        if !receiver.dir(&first).exists() && !receiver.dir(&second.shipment_id).exists() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!receiver.dir(&first).exists());
    assert!(!receiver.dir(&second.shipment_id).exists());
    assert!(receiver.dir(&third.shipment_id).is_dir());
}

#[test]
fn a_failed_assembly_keeps_its_rejection_after_restart() {
    let temp = TestRoot::created("v2-shipment-assembly-failure");
    let paths = paths_with_config(&temp.0);
    let receiver = ShelfShipments::new(paths.clone(), None);
    let id = receiver.open(LibraryId::now_v7()).unwrap().shipment_id;
    // 実体と台帳のハッシュは合うが、棚として開けない台帳を送る。
    let bytes = b"invalid database";
    let database = ObjectStore::plan(&bytes[..]).unwrap();
    let (chunk, body) = piep_storage::encode_chunk(bytes).unwrap();
    receiver
        .put_chunk(
            &id,
            &WireChunk {
                id: chunk.id.to_string(),
                length: chunk.length,
            },
            &body,
        )
        .unwrap();
    receiver.commit(&id, &database).unwrap();
    let rejected = PublicationState::Rejected {
        reason: Rejection::AssemblyFailed,
    };
    for _ in 0..600 {
        let state = receiver.result(&id).unwrap().state;
        if state != PublicationState::Assembling {
            assert_eq!(state, rejected);
            drop(receiver);
            apply_pending(&paths);
            let restarted = ShelfShipments::new(paths, None);
            assert_eq!(restarted.result(&id).unwrap().state, rejected);
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    panic!("組み立ての拒否を確認できません");
}

#[tokio::test]
async fn a_superseded_reservation_is_rejected_for_its_own_shipment() {
    use crate::server::store::Role;
    use crate::server::sync_send::{admin_get, ClientCache, RemoteServer};

    let temp = TestRoot::created("v2-shipment-superseded");
    let paths = paths_with_config(&temp.0);
    let desktop = Library::create(&temp.0.join("desktop")).unwrap();
    save(&desktop, "1", "本文");
    let receiver = ShelfShipments::new(paths.clone(), None);
    ship(&receiver, &desktop, &temp.0);
    let id = receiver.status().shipment_id.unwrap();
    let staged = temp.0.join("staged");
    desktop.backup(&staged).unwrap();
    let alternative = super::super::generations::stage(&paths, &staged).unwrap();
    super::super::generations::activate(&paths, alternative).unwrap();
    drop(receiver);

    apply_pending(&paths);
    let restarted = ShelfShipments::new(paths.clone(), None);
    assert_eq!(
        restarted.result(&id).unwrap().state,
        PublicationState::Rejected {
            reason: Rejection::Superseded
        }
    );
    assert_eq!(
        load_config(&paths).unwrap().shelf.unwrap().generation,
        Some(alternative)
    );
    assert!(!restarted.pending());
    assert!(restarted.open(desktop.id).is_ok());

    // 次の起動で同じ拒否を重ねて記録しない。
    let (base, store, _, serving) = serve(&paths, "127.0.0.1:0").await;
    let admin = store
        .consume_pairing(
            &store
                .issue_pairing(Role::Admin, std::time::Duration::from_secs(60))
                .unwrap(),
            "デスクトップ",
        )
        .unwrap();
    let remote = RemoteServer {
        url: base,
        fingerprint: None,
    };
    let audit = admin_get(
        &ClientCache::default(),
        &remote,
        &admin.token,
        "audit?kind=library&ok=false",
    )
    .await
    .unwrap();
    let audit = audit.as_array().unwrap();
    assert_eq!(audit.len(), 1, "{audit:?}");
    assert_eq!(audit[0]["kind"], "library");
    assert_eq!(audit[0]["action"], "ライブラリの公開を拒否");
    assert_eq!(audit[0]["actor"], "サーバー");
    assert_eq!(audit[0]["ok"], false);
    assert_eq!(
        audit[0]["detail"],
        format!("送信 ID {id}・引き継ぎ元のライブラリが変わりました")
    );
    stop(serving).await;
}

#[test]
fn a_broken_publication_reservation_is_audited() {
    let temp = TestRoot::created("v2-shipment-broken-reservation");
    let paths = paths_with_config(&temp.0);
    let marker = paths.root.join(PENDING);
    fs::write(&marker, "壊れた予約").unwrap();

    apply_pending(&paths);

    assert!(marker.exists());
    let store = ServerStore::open(&paths.store()).unwrap();
    let audit = store
        .list_audit(Some("library"), Some(false), None, 10)
        .unwrap();
    assert_eq!(audit.len(), 1);
    assert_eq!(audit[0].action, "ライブラリの公開に失敗");
    assert_eq!(audit[0].actor, "サーバー");
    assert!(!audit[0].ok);
    assert_eq!(
        audit[0].detail.as_deref(),
        Some("ライブラリの切り替え処理を完了できませんでした。次の起動で再試行します")
    );
}

#[test]
fn reading_permission_is_written_per_device_and_keeps_the_rest_of_the_settings() {
    let temp = TestRoot::created("v2-readers");
    let paths = paths_with_config(&temp.0);
    assert!(
        set_reader(&paths, "phone", true, |_| panic!("保存前に反映しました")).is_err(),
        "棚を配る前は付けられない"
    );
    let desktop = Library::create(&temp.0.join("desktop")).unwrap();
    save(&desktop, "1", "本文");
    let shipments = ShelfShipments::new(paths.clone(), None);
    ship(&shipments, &desktop, &temp.0);
    apply_pending(&paths);
    let owner = Id::new(desktop.id).unwrap();
    let apply = |device: &str, subject| {
        let readers = load_config(&paths).unwrap().shelf.unwrap().readers;
        assert_eq!(readers.get(device).copied(), subject);
        Ok(())
    };
    set_reader(&paths, "phone", true, |subject| apply("phone", subject)).unwrap();
    set_reader(&paths, "tablet", true, |subject| apply("tablet", subject)).unwrap();
    set_reader(&paths, "tablet", false, |subject| apply("tablet", subject)).unwrap();
    let config = load_config(&paths).unwrap();
    let readers = &config.shelf.unwrap().readers;
    assert_eq!(readers.get("phone"), Some(&owner));
    assert!(!readers.contains_key("tablet"));
    assert!(!config.update.auto);
}

/// 単独サーバーを一つ、この試験の中で動かす（`run_locked` と同じ組み方）。
async fn serve(
    paths: &ServerPaths,
    address: &str,
) -> (
    String,
    Arc<ServerStore>,
    Option<Arc<crate::server::reader::Context>>,
    Serving,
) {
    let outcome = apply_pending_with(paths, |_| {});
    assert!(outcome.is_ok(), "棚の切り替えを完了できません: {outcome:?}");
    record_outcome(paths, outcome);
    let config = load_config(paths).unwrap();
    let parts = crate::server::standalone::assemble(paths, None, None).unwrap();
    let store = Arc::clone(&parts.context.store);
    let mut served = None;
    let mut shelf = None;
    if let Some(settings) = &config.shelf {
        let opened = settings.open(paths, Arc::clone(&store)).unwrap();
        served = Some(Arc::clone(opened.library()));
        shelf = Some(Arc::clone(&opened));
        parts.context.set_reader_shelf(opened).unwrap();
    }
    let shipments = Arc::new(ShelfShipments::new(paths.clone(), served));
    parts.context.set_shipments(paths.clone(), shipments);
    let shelf_root = shelf.as_ref().map(|ctx| ctx.library().root().to_owned());
    let router = crate::server::http::combined_router(Arc::clone(&parts.context));
    let listener = tokio::net::TcpListener::bind(address).await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (shutdown, closed) = tokio::sync::oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = closed.await;
            })
            .await
            .unwrap()
    });
    (
        base,
        store,
        shelf,
        Serving {
            shutdown,
            task,
            shelf_root,
        },
    )
}

/// 試験の中で動かしている単独サーバー。
struct Serving {
    shutdown: tokio::sync::oneshot::Sender<()>,
    task: tokio::task::JoinHandle<()>,
    shelf_root: Option<PathBuf>,
}

async fn restart_when_pending(
    paths: &ServerPaths,
    base: &str,
    serving: Serving,
) -> (
    String,
    Arc<ServerStore>,
    Option<Arc<crate::server::reader::Context>>,
    Serving,
) {
    restart_when_pending_within(paths, base, serving, Duration::from_secs(30)).await
}

/// 組み立てを待つ長さを選ぶ。実データの棚全体を送る計測では 30 秒に収まらない。
async fn restart_when_pending_within(
    paths: &ServerPaths,
    base: &str,
    serving: Serving,
    limit: Duration,
) -> (
    String,
    Arc<ServerStore>,
    Option<Arc<crate::server::reader::Context>>,
    Serving,
) {
    tokio::time::timeout(limit, async {
        while !paths.root.join(PENDING).is_file() {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("棚を組み終えません");
    stop(serving).await;
    serve(paths, base.strip_prefix("http://").unwrap()).await
}

/// 止めて、開いていた棚を手放すまで待つ。
///
/// 接続は穏やかに閉じる（AUD-024）。本文の索引を作るスレッドは HTTP の停止後も棚を持てる。
/// 本番は見張り役が本体の終了を待つ。試験は同じプロセスで立て直すため、前の棚の錠が外れる
/// ところまで確かめる。呼び手も、返された棚の参照を先に手放す。
async fn stop(serving: Serving) {
    let _ = serving.shutdown.send(());
    tokio::time::timeout(Duration::from_secs(30), serving.task)
        .await
        .expect("待ち受けが止まりません")
        .unwrap();
    if let Some(root) = serving.shelf_root {
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(root.join(".library.lock"))
            .expect("前の棚の錠を開けません");
        tokio::time::timeout(Duration::from_secs(30), async {
            let mut checks = tokio::time::interval(Duration::from_millis(10));
            loop {
                checks.tick().await;
                match lock.try_lock() {
                    Ok(()) => break,
                    Err(std::fs::TryLockError::WouldBlock) => {}
                    Err(error) => panic!("前の棚の錠を確かめられません: {error}"),
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("前の棚の錠が外れません: {}", root.display()));
        lock.unlock().expect("前の棚の錠を外せません");
    }
}

#[tokio::test]
async fn restart_waits_for_search_to_release_the_previous_generation() {
    use super::super::generations::{activate, stage};

    let temp = TestRoot::created("v2-shipment-restart");
    let paths = paths_with_config(&temp.0);
    let source = temp.0.join("desktop");
    let desktop = Library::create(&source).unwrap();
    save(&desktop, "1", "本文");
    let library_id = desktop.id;
    drop(desktop);
    let previous = stage(&paths, &source).unwrap();
    activate(&paths, previous).unwrap();
    let next = stage(&paths, &source).unwrap();
    let pending = Pending {
        shipment_id: uuid::Uuid::now_v7().to_string(),
        library_id,
        previous: ShelfSource::Generation(previous),
        next_generation: next,
        works: 1,
    };

    // 前の棚の索引スレッドだけ止めて、待ち受けが終わったあとまで棚を持たせる。
    let (release, gate) = std::sync::mpsc::channel();
    crate::server::reader::SEARCH_START_GATE.set(Some(gate));
    let (base, store, shelf, serving) = serve(&paths, "127.0.0.1:0").await;
    drop(shelf);
    let listener = serving.task.abort_handle();
    write_atomic(
        &paths.root.join(PENDING),
        &serde_json::to_vec(&pending).unwrap(),
    )
    .unwrap();
    let restarting = restart_when_pending(&paths, &base, serving);
    tokio::pin!(restarting);
    tokio::time::timeout(Duration::from_secs(30), async {
        tokio::select! {
            biased;
            _ = &mut restarting => panic!("前の棚を手放す前に再起動しました"),
            () = async {
                while !listener.is_finished() {
                    tokio::task::yield_now().await;
                }
            } => {}
        }
    })
    .await
    .expect("待ち受けが止まりません");
    assert!(matches!(
        Library::open(&generation_path(&paths, previous).unwrap()),
        Err(crate::library::Error::Busy)
    ));
    drop(store);
    release.send(()).unwrap();
    let (_, _, shelf, serving) = restarting.await;
    assert!(shelf.is_some());
    // 開いたままだった前の棚の索引を、新しい棚が引き継ぐ。
    assert!(!generation_path(&paths, previous)
        .unwrap()
        .join("derived/search-index")
        .exists());
    assert_eq!(
        load_config(&paths).unwrap().shelf.unwrap().generation,
        Some(next)
    );
    assert!(!paths.root.join(PENDING).exists());
    drop(shelf);
    stop(serving).await;
}

#[tokio::test]
async fn the_desktop_sends_its_shelf_over_http_and_only_changed_parts_go_the_second_time() {
    use crate::server::store::Role;
    use crate::server::sync_send::{
        admin_get, admin_post, admin_put, ClientCache, RemoteServer, SendHandle,
    };

    let temp = TestRoot::created("v2-shipment-http");
    let paths = paths_with_config(&temp.0);
    let desktop = Arc::new(Library::create(&temp.0.join("desktop")).unwrap());
    let paged = save(&desktop, "1", "一[newpage]二");
    save(&desktop, "2", "本文");

    let (base, store, shelf, serving) = serve(&paths, "127.0.0.1:0").await;
    assert!(shelf.is_none());
    store.audit("system", "起動", "サーバー", None, true, None);
    let admin = store
        .consume_pairing(
            &store
                .issue_pairing(Role::Admin, Duration::from_secs(60))
                .unwrap(),
            "デスクトップ",
        )
        .unwrap();
    let phone = store
        .consume_pairing(
            &store
                .issue_pairing(Role::Reader, Duration::from_secs(60))
                .unwrap(),
            "携帯",
        )
        .unwrap();
    let clients = ClientCache::default();
    let remote = RemoteServer {
        url: base,
        fingerprint: None,
    };
    // 棚を配る前は、携帯に許可を付けられない。
    assert!(admin_put(
        &clients,
        &remote,
        &admin.token,
        &format!("devices/{}/shelf", phone.device_id),
        &serde_json::json!({"read": true}),
    )
    .await
    .is_err());
    let handle = SendHandle::new();
    let outgoing = temp.0.join("outgoing");
    drop(store);
    let (first, (_, store, shelf, serving)) = tokio::join!(
        crate::server::shelf_send::send_shelf(
            &clients,
            &remote,
            &admin.token,
            Arc::clone(&desktop),
            &outgoing,
            &handle,
        ),
        restart_when_pending(&paths, &remote.url, serving),
    );
    let first = first.unwrap();
    assert_eq!(first.works, 2);
    assert!(first.sent > 0);
    assert!(!outgoing.exists(), "送り手の作業場所は片付ける");

    // 立ち上げ直すと送った棚を配る。携帯ごとに許可を付けると、すぐ読める。
    let shelf = shelf.expect("送った棚を配る");
    assert!(!shelf.reads(&phone.device_id));
    let status = admin_get(&clients, &remote, &admin.token, "status")
        .await
        .unwrap();
    assert_eq!(status["shelfPending"], false);
    assert_eq!(
        status["shelf"]["syncEpoch"],
        first.sync_epoch.get().to_string()
    );
    admin_put(
        &clients,
        &remote,
        &admin.token,
        &format!("devices/{}/shelf", phone.device_id),
        &serde_json::json!({"read": true}),
    )
    .await
    .unwrap();
    assert!(shelf.reads(&phone.device_id));
    let devices = admin_get(&clients, &remote, &admin.token, "devices")
        .await
        .unwrap();
    let row = devices
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == phone.device_id.as_str())
        .unwrap()
        .clone();
    assert_eq!(row["readsShelf"], true);
    assert_eq!(row["requestsSaves"], false);
    // 管理者の登録には付けられない。
    assert!(admin_put(
        &clients,
        &remote,
        &admin.token,
        &format!("devices/{}/shelf", admin.device_id),
        &serde_json::json!({"read": true}),
    )
    .await
    .is_err());

    // 携帯が配っている棚に読書位置を書き、デスクトップはそれを管理の口から読める。
    let at = ReadingLocation::Source {
        snapshot: paged.snapshot_id,
        anchor: ReadingAnchor::Page {
            page: 1,
            ratio_ppm: 0,
            line: None,
        },
    };
    let phone_device = LibraryId::now_v7();
    shelf
        .library()
        .set_reading_position(ReadingUpdate {
            request: LibraryId::now_v7(),
            work: paged.entity_id,
            user: desktop.id,
            device: phone_device,
            expected: 0,
            location: Some(at.clone()),
            finished: false,
            reader_pages: Some(2),
        })
        .unwrap();
    let reading = admin_get(
        &clients,
        &remote,
        &admin.token,
        "shelf/reading?cursor=&limit=10",
    )
    .await
    .unwrap();
    assert_eq!(reading["items"].as_array().unwrap().len(), 1);
    // デスクトップ版で読んだだけの位置は、棚を送り直さずに同じ口へ届く。新しいほうが残る。
    let phone_read = shelf
        .library()
        .reading_position(paged.entity_id, desktop.id)
        .unwrap();
    let line = crate::library::PageLine {
        mark: 7,
        part_ppm: 500_000,
    };
    let mut further = crate::library::ReadingPosition {
        location: Some(ReadingLocation::Source {
            snapshot: paged.snapshot_id,
            anchor: ReadingAnchor::Page {
                page: 1,
                ratio_ppm: 250_000,
                line: Some(line),
            },
        }),
        finished: false,
        device: Some(crate::commands::shelf::desktop_device(&desktop)),
        updated_at: phone_read.updated_at.map(|at| at - 1),
        generation: 3,
    };
    for (later, accepted) in [(0, 0), (2, 1), (0, 0)] {
        further.updated_at = further.updated_at.map(|at| at + later);
        let answer = admin_post(
            &clients,
            &remote,
            &admin.token,
            "shelf/reading",
            &serde_json::json!({
                "libraryId": desktop.id,
                "items": [
                    {"work": LibraryId::now_v7(), "position": further},
                    {"work": paged.entity_id, "position": further},
                ],
            }),
        )
        .await
        .unwrap();
        assert_eq!(answer["accepted"], accepted);
    }
    let kept = shelf
        .library()
        .reading_position(paged.entity_id, desktop.id)
        .unwrap();
    assert_eq!(kept.location, further.location);
    assert_eq!(kept.device, further.device);
    assert_eq!(kept.updated_at, further.updated_at);
    // 携帯がそのあとに書いた位置は、デスクトップ版の位置を届け直しても残る。
    shelf
        .library()
        .set_reading_position(ReadingUpdate {
            request: LibraryId::now_v7(),
            work: paged.entity_id,
            user: desktop.id,
            device: phone_device,
            expected: kept.generation,
            location: Some(at.clone()),
            finished: false,
            reader_pages: Some(2),
        })
        .unwrap();
    let answer = admin_post(
        &clients,
        &remote,
        &admin.token,
        "shelf/reading",
        &serde_json::json!({
            "libraryId": desktop.id,
            "items": [{"work": paged.entity_id, "position": further}],
        }),
    )
    .await
    .unwrap();
    assert_eq!(answer["accepted"], 0);
    // ほかのライブラリの位置は受けない。
    assert!(admin_post(
        &clients,
        &remote,
        &admin.token,
        "shelf/reading",
        &serde_json::json!({"libraryId": LibraryId::now_v7(), "items": []}),
    )
    .await
    .is_err());
    // お気に入りも同じように読める。初めは全部、印のあとは変わった分だけ。
    let liked = shelf
        .library()
        .user_state(paged.entity_id, desktop.id)
        .unwrap();
    shelf
        .library()
        .set_favorite(
            LibraryId::now_v7(),
            paged.entity_id,
            desktop.id,
            liked.generation,
            true,
        )
        .unwrap();
    let favorites = admin_get(
        &clients,
        &remote,
        &admin.token,
        "shelf/favorites?cursor=&limit=10",
    )
    .await
    .unwrap();
    let item = favorites["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["work"] == paged.entity_id.to_string())
        .cloned()
        .unwrap();
    assert_eq!(item["favorite"], true);
    let mut cursor = favorites["cursor"].as_str().unwrap().to_string();
    let mut more = favorites["more"] == true;
    while more {
        let page = admin_get(
            &clients,
            &remote,
            &admin.token,
            &format!("shelf/favorites?cursor={cursor}&limit=10"),
        )
        .await
        .unwrap();
        cursor = page["cursor"].as_str().unwrap().to_string();
        more = page["more"] == true;
    }
    let after = admin_get(
        &clients,
        &remote,
        &admin.token,
        &format!("shelf/favorites?cursor={cursor}&limit=10"),
    )
    .await
    .unwrap();
    assert!(after["items"].as_array().unwrap().is_empty(), "{after}");

    // 二回目：一作品だけ足した。送るのは新しい実体と、変わった台帳の部分だけ。
    save(&desktop, "3", "三つめ");
    drop(shelf);
    drop(store);
    let (second, (_, _store, shelf, serving)) = tokio::join!(
        crate::server::shelf_send::send_shelf(
            &clients,
            &remote,
            &admin.token,
            Arc::clone(&desktop),
            &outgoing,
            &handle,
        ),
        restart_when_pending(&paths, &remote.url, serving),
    );
    let second = second.unwrap();
    assert_eq!(second.works, 3);
    assert!(second.sent < first.sent, "{second:?} / {first:?}");
    assert_ne!(second.sync_epoch, first.sync_epoch);
    let shelf = shelf.unwrap();
    assert!(shelf.reads(&phone.device_id), "許可は設定に残る");
    let moved = shelf
        .library()
        .reading_position(paged.entity_id, desktop.id)
        .unwrap();
    assert_eq!(moved.location, Some(at));
    assert_eq!(moved.device, Some(phone_device));
    assert!(
        shelf
            .library()
            .user_state(paged.entity_id, desktop.id)
            .unwrap()
            .favorite,
        "携帯が前の世代で付けたお気に入りも残る"
    );

    admin_put(
        &clients,
        &remote,
        &admin.token,
        &format!("devices/{}/shelf", phone.device_id),
        &serde_json::json!({"read": false}),
    )
    .await
    .unwrap();
    assert!(!shelf.reads(&phone.device_id));
    let opened = admin_post(
        &clients,
        &remote,
        &admin.token,
        "shelf/shipments",
        &serde_json::json!({"libraryId": desktop.id}),
    )
    .await
    .unwrap();
    let shipment_id = opened["shipmentId"].as_str().unwrap();
    let result = admin_get(
        &clients,
        &remote,
        &admin.token,
        &format!("shelf/shipments/{shipment_id}"),
    )
    .await
    .unwrap();
    assert_eq!(result["shipmentId"], shipment_id);
    assert_eq!(result["state"], "receiving");

    let audit = admin_get(&clients, &remote, &admin.token, "audit?kind=library")
        .await
        .unwrap();
    let audit = audit.as_array().unwrap();
    let expected = [
        ("ライブラリの同期を開始", "デスクトップ版"),
        ("ライブラリを公開", "サーバー"),
        ("ライブラリの同期を確定", "デスクトップ版"),
        ("ライブラリの同期を開始", "デスクトップ版"),
        ("ライブラリを公開", "サーバー"),
        ("ライブラリの同期を確定", "デスクトップ版"),
        ("ライブラリの同期を開始", "デスクトップ版"),
    ];
    assert_eq!(audit.len(), expected.len(), "{audit:?}");
    for (row, (action, actor)) in audit.iter().zip(expected) {
        assert_eq!(row["kind"], "library");
        assert_eq!(row["action"], action);
        assert_eq!(row["actor"], actor);
        assert_eq!(row["ok"], true);
    }
    assert_eq!(audit[0]["detail"], format!("送信 ID {shipment_id}"));
    let grants = admin_get(&clients, &remote, &admin.token, "audit?kind=device")
        .await
        .unwrap();
    let grants: Vec<_> = grants
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["action"] == "閲覧の許可の変更")
        .map(|row| row["detail"].as_str().unwrap())
        .collect();
    assert_eq!(grants, ["携帯・オフ", "携帯・オン"]);
    drop(shelf);
    stop(serving).await;
}

#[tokio::test]
async fn works_saved_on_the_server_reach_the_desktop_before_the_next_shipment() {
    use crate::server::shelf_captures::receive;
    use crate::server::store::Role;
    use crate::server::sync_send::{ClientCache, RemoteServer, SendHandle};

    let temp = TestRoot::created("v2-captures-http");
    let paths = paths_with_config(&temp.0);
    let desktop = Arc::new(Library::create(&temp.0.join("desktop")).unwrap());
    let one = save(&desktop, "1", "本文");
    let (base, store, _, serving) = serve(&paths, "127.0.0.1:0").await;
    let admin = store
        .consume_pairing(
            &store
                .issue_pairing(Role::Admin, Duration::from_secs(60))
                .unwrap(),
            "デスクトップ",
        )
        .unwrap();
    drop(store);
    let clients = ClientCache::default();
    let remote = RemoteServer {
        url: base,
        fingerprint: None,
    };
    let (handle, outgoing) = (SendHandle::new(), temp.0.join("outgoing"));
    let work = temp.0.join("incoming");
    let pull = |cursor: String| {
        let (clients, remote, token) = (&clients, &remote, admin.token.as_str());
        let (desktop, work) = (Arc::clone(&desktop), &work);
        async move { receive(clients, remote, token, desktop, work, &cursor).await }
    };
    // 棚を配っていないサーバーには、受け取るものが無い。
    assert!(pull(String::new()).await.unwrap().is_none());
    let (sent, (_, store, shelf, serving)) = tokio::join!(
        crate::server::shelf_send::send_shelf(
            &clients,
            &remote,
            &admin.token,
            Arc::clone(&desktop),
            &outgoing,
            &handle,
        ),
        restart_when_pending(&paths, &remote.url, serving),
    );
    sent.unwrap();
    let shelf = shelf.unwrap();
    let nothing = pull(String::new()).await.unwrap().unwrap();
    assert_eq!(nothing.adoption, Default::default());

    // サーバーが改稿と新しい作品を保存した。
    let revised = save(shelf.library(), "1", "直された本文");
    save(shelf.library(), "2", "サーバーの本文");
    let received = pull(nothing.cursor).await.unwrap().unwrap();
    assert_eq!((received.adoption.added, received.adoption.updated), (1, 1));
    assert!(!received.more);
    assert!(!work.exists(), "受け取りの作業場所は片付ける");
    assert_eq!(desktop.works(10).unwrap().len(), 2);
    assert_eq!(
        desktop.current_snapshot(one.entity_id).unwrap(),
        revised.snapshot_id
    );
    desktop.verify().unwrap();
    // 受け取った印からは何も来ない。印を失って初めから受け取り直しても増えない。
    let after = pull(received.cursor.clone()).await.unwrap().unwrap();
    assert_eq!(after.adoption, Default::default());
    assert_eq!(after.cursor, received.cursor);
    let again = pull(String::new()).await.unwrap().unwrap();
    assert_eq!(again.adoption, Default::default());

    // 次に送った棚には入っているので、入れ替えたあとに受け取り直すものは無い。
    drop(shelf);
    drop(store);
    let (sent, (_, _store, shelf, serving)) = tokio::join!(
        crate::server::shelf_send::send_shelf(
            &clients,
            &remote,
            &admin.token,
            Arc::clone(&desktop),
            &outgoing,
            &handle,
        ),
        restart_when_pending(&paths, &remote.url, serving),
    );
    assert_eq!(sent.unwrap().works, 2);
    let after = pull(received.cursor).await.unwrap().unwrap();
    assert_eq!(after.adoption, Default::default());

    // 鍵の無い相手には渡さない。
    let refused = receive(&clients, &remote, "wrong", Arc::clone(&desktop), &work, "").await;
    assert!(refused.is_err());
    drop(shelf);
    stop(serving).await;
}

/// `shelf/` には台帳と対象作品の実体の写しを置く。`works.txt` は対象作品の ID を
/// 1 行に 1 件ずつハイフンなしの 32 桁の十六進数で並べる（2 件以上）。
/// `PIEP_SHIP_SERVER` で試験サーバーの親フォルダーを指定できる。省略すると
/// `PIEP_SHIP_PROBE` の中に作る。試験は写しを書き換え、その場で起動したサーバーへ二度送る。
/// `PIEP_SHIP_WHOLE=1` なら対象作品だけの部分写しを作らず、`shelf/` の全作品を送る。
#[tokio::test]
#[ignore = "棚の部分送信を測る（PIEP_SHIP_PROBE に棚の写し shelf/ と works.txt を置いたフォルダーを指定し --ignored --nocapture で実行）"]
async fn probe_shipping_a_real_partial_shelf() {
    use crate::server::store::Role;
    use crate::server::sync_send::{admin_get, ClientCache, RemoteServer, SendHandle};
    use std::time::Instant;

    let Some(probe) = std::env::var_os("PIEP_SHIP_PROBE").map(PathBuf::from) else {
        return;
    };
    struct Print;
    impl log::Log for Print {
        fn enabled(&self, _: &log::Metadata) -> bool {
            true
        }
        fn log(&self, record: &log::Record) {
            eprintln!("[{}] {}", record.level(), record.args());
        }
        fn flush(&self) {}
    }
    static PRINT: Print = Print;
    let _ = log::set_logger(&PRINT);
    log::set_max_level(log::LevelFilter::Warn);
    let copy = Library::open(&probe.join("shelf")).unwrap();
    let works: Vec<LibraryId> = fs::read_to_string(probe.join("works.txt"))
        .unwrap()
        .lines()
        .map(|hex| uuid::Uuid::from_slice(&hex_bytes(hex)).unwrap())
        .collect();

    // 一つ目の測り：全体の台帳（実データの大きさ）で、小さな書き込みのあと変わる部分の数。
    let scratch = probe.join(format!("measure-{}", uuid::Uuid::now_v7()));
    fs::create_dir_all(&scratch).unwrap();
    let plan = |name: &str| ObjectStore::plan(fs::File::open(scratch.join(name)).unwrap()).unwrap();
    let started = Instant::now();
    let objects = copy.ship_snapshot(&scratch.join("a.db")).unwrap();
    let snapshot_a = started.elapsed();
    let started = Instant::now();
    let a = plan("a.db");
    let split_a = started.elapsed();
    let state = copy.user_state(works[0], copy.id).unwrap();
    copy.set_favorite(
        LibraryId::now_v7(),
        works[0],
        copy.id,
        state.generation,
        !state.favorite,
    )
    .unwrap();
    copy.ship_snapshot(&scratch.join("b.db")).unwrap();
    let b = plan("b.db");
    let before: std::collections::HashSet<_> = a.chunks.iter().map(|chunk| chunk.id).collect();
    let changed = b
        .chunks
        .iter()
        .filter(|chunk| !before.contains(&chunk.id))
        .count();
    let started = Instant::now();
    let mut encoded = 0;
    let mut offset = 0;
    let bytes = fs::read(scratch.join("b.db")).unwrap();
    for chunk in &b.chunks {
        let block = &bytes[offset..offset + chunk.length as usize];
        offset += chunk.length as usize;
        if !before.contains(&chunk.id) {
            encoded += piep_storage::encode_chunk(block).unwrap().1.len();
        }
    }
    println!(
        "full-db bytes={} parts={} changed_after_one_favorite={changed} encoded_bytes={encoded} encode={:?} objects_referenced={} snapshot={snapshot_a:?} plan={split_a:?}",
        a.length,
        a.chunks.len(),
        started.elapsed(),
        objects.len(),
    );
    fs::remove_dir_all(&scratch).unwrap();

    // 二つ目：棚の全体か、一人の作者の部分写しを自立させた棚を、手元のサーバーへ送る。
    let whole = std::env::var_os("PIEP_SHIP_WHOLE").is_some_and(|value| value == "1");
    let (desktop, part) = if whole {
        (Arc::new(copy), None)
    } else {
        let part = probe.join(format!("part-{}", uuid::Uuid::now_v7()));
        let copied = copy.copy_works(&works, &part).unwrap();
        drop(copy);
        fs::rename(part.join("library-part.json"), part.join("library.json")).unwrap();
        println!("partial works={} copied={copied:?}", works.len());
        (Arc::new(Library::open(&part).unwrap()), Some(part))
    };
    let limit = Duration::from_secs(if whole { 2 * 60 * 60 } else { 30 });

    // サーバーの置き場は短い場所に（実際のサーバーの置き場も短い。長いと 260 文字を超える）。
    let server_root = std::env::var_os("PIEP_SHIP_SERVER")
        .map(PathBuf::from)
        .unwrap_or_else(|| probe.clone())
        .join(format!(
            "s{}",
            &uuid::Uuid::now_v7().simple().to_string()[..8]
        ));
    let paths = paths_with_config(&server_root);
    let (base, store, _, serving) = serve(&paths, "127.0.0.1:0").await;
    let admin = store
        .consume_pairing(
            &store
                .issue_pairing(Role::Admin, Duration::from_secs(60))
                .unwrap(),
            "確認",
        )
        .unwrap();
    let clients = ClientCache::default();
    let remote = RemoteServer {
        url: base,
        fingerprint: None,
    };
    let handle = SendHandle::new();
    let outgoing = probe.join("outgoing");
    let started = Instant::now();
    drop(store);
    let (first, (_, store, shelf, serving)) = tokio::join!(
        crate::server::shelf_send::send_shelf(
            &clients,
            &remote,
            &admin.token,
            Arc::clone(&desktop),
            &outgoing,
            &handle,
        ),
        restart_when_pending_within(&paths, &remote.url, serving, limit),
    );
    let first =
        first.unwrap_or_else(|error| panic!("{error} ({})", handle.progress.lock().unwrap().phase));
    let first_time = started.elapsed();
    let first_bytes = handle.progress.lock().unwrap().bytes_total;
    let shelf = shelf.unwrap();
    let status = admin_get(&clients, &remote, &admin.token, "status")
        .await
        .unwrap();
    println!(
        "first send works={:?} sent={} bytes={} time={:?} served={}",
        first.works, first.sent, first_bytes, first_time, status["shelf"]["works"]
    );
    shelf.library().verify().unwrap();
    let index = |library: &Library| {
        let started = Instant::now();
        let report = library.sync_search_index(&mut |_, _| {}).unwrap();
        println!(
            "search index indexed={} time={:?}",
            report.indexed,
            started.elapsed()
        );
    };
    index(shelf.library());
    // 送った棚と手元の棚の作品が同じか。
    let count = |library: &Library| -> i64 {
        library
            .reader()
            .unwrap()
            .query_row("SELECT count(*) FROM library_items", [], |row| row.get(0))
            .unwrap()
    };
    assert_eq!(count(shelf.library()), count(&desktop));

    let state = desktop.user_state(works[1], desktop.id).unwrap();
    desktop
        .set_favorite(
            LibraryId::now_v7(),
            works[1],
            desktop.id,
            state.generation,
            !state.favorite,
        )
        .unwrap();
    let started = Instant::now();
    drop(shelf);
    drop(store);
    let (second, (_, store, shelf, serving)) = tokio::join!(
        crate::server::shelf_send::send_shelf(
            &clients,
            &remote,
            &admin.token,
            Arc::clone(&desktop),
            &outgoing,
            &handle,
        ),
        restart_when_pending_within(&paths, &remote.url, serving, limit),
    );
    let second = second.unwrap();
    let second_bytes = handle.progress.lock().unwrap().bytes_total;
    println!(
        "second send (one favorite) sent={} bytes={} time={:?}",
        second.sent,
        second_bytes,
        started.elapsed()
    );
    let shelf = shelf.unwrap();
    assert_eq!(count(shelf.library()), count(&desktop));
    // 前の世代の索引を引き継いでいれば、変わった作品だけを直す。
    index(shelf.library());
    drop(shelf);
    stop(serving).await;
    drop(store);
    drop(desktop);
    for dir in std::iter::once(&server_root).chain(&part) {
        if let Err(error) = fs::remove_dir_all(dir) {
            println!("片付けられません（あとで消す）: {} {error}", dir.display());
        }
    }
}

fn hex_bytes(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
        .collect()
}

#[test]
fn phone_edits_survive_each_swap_until_the_desktop_has_them() {
    use crate::library_phone_edits::{phone_request, PhoneEdit, PhoneEditOutcome, PhoneWork};
    let temp = TestRoot::created("v2-shipment-edits");
    let paths = paths_with_config(&temp.0);
    let desktop = Library::create(&temp.0.join("desktop")).unwrap();
    save(&desktop, "1", "本文");
    save(&desktop, "2", "本文");
    ship(&ShelfShipments::new(paths.clone(), None), &desktop, &temp.0);
    apply_pending(&paths);
    let serving = || {
        let shelf = load_config(&paths).unwrap().shelf.unwrap();
        Arc::new(Library::open(&shelf.root(&paths).unwrap()).unwrap())
    };
    let store = ServerStore::open(&paths.store()).unwrap();
    let ask = |served: &Library, edit: &PhoneEdit| {
        let request = phone_request(LibraryId::now_v7());
        assert!(store
            .keep_phone_edit(desktop.id, "phone", request, edit)
            .unwrap());
        assert_eq!(
            served.apply_phone_edit(request, edit, None).unwrap(),
            PhoneEditOutcome::Applied
        );
        request
    };
    let watch = |key: &str| PhoneEdit::WatchWork {
        work: PhoneWork {
            provider: "pixiv".into(),
            key: key.into(),
        },
        watching: true,
    };
    let served = serving();
    let shipments = ShelfShipments::new(paths.clone(), Some(Arc::clone(&served)));
    let kept = ask(&served, &watch("1"));
    let overruled = ask(&served, &watch("2"));
    let collection = ask(
        &served,
        &PhoneEdit::CreateCollection {
            title: "あとで".into(),
            works: vec![],
        },
    );
    // その間に、デスクトップ版は二つ目の作品の監視を自分で外した（一度付けてから）。
    let second = desktop.work_by_key("pixiv", "2").unwrap().unwrap();
    for watching in [true, false] {
        let generation = desktop.user_state(second, desktop.id).unwrap().generation;
        desktop
            .set_user_state(
                LibraryId::now_v7(),
                second,
                desktop.id,
                generation,
                crate::library::UserStateChange {
                    favorite: None,
                    watching: Some(watching),
                },
            )
            .unwrap();
    }
    ship(&shipments, &desktop, &temp.0);
    drop((shipments, served));
    // 引き継いだところで止まっても、控えを失わずにやり直す。
    std::panic::catch_unwind(|| {
        apply_pending_with(&paths, |stage| {
            if stage == SwapStage::AfterAdoption {
                std::panic::panic_any(stage);
            }
        })
        .unwrap();
    })
    .unwrap_err();
    let requests = || -> Vec<LibraryId> {
        let kept = store.phone_edits(desktop.id, 0, 10).unwrap();
        kept.into_iter().map(|kept| kept.request).collect()
    };
    assert_eq!(requests(), [kept, collection]);
    apply_pending(&paths);
    assert_eq!(requests(), [kept, collection]);
    let served = serving();
    let watching = |library: &Library, key: &str| {
        let work = library.work_by_key("pixiv", key).unwrap().unwrap();
        library.user_state(work, library.id).unwrap().watching
    };
    assert!(watching(&served, "1"));
    assert!(!watching(&served, "2"), "{overruled}");
    assert!(served.collection_exists(collection).unwrap());

    // デスクトップ版が取り込んで送り直すと、控えは空になり、変更は棚に残る。
    for item in store.phone_edits(desktop.id, 0, 10).unwrap() {
        desktop
            .apply_phone_edit(item.request, &item.edit, None)
            .unwrap();
    }
    let shipments = ShelfShipments::new(paths.clone(), Some(Arc::clone(&served)));
    ship(&shipments, &desktop, &temp.0);
    drop((shipments, served));
    apply_pending(&paths);
    assert!(requests().is_empty());
    let served = serving();
    assert!(watching(&served, "1"));
    assert!(served.collection_exists(collection).unwrap());
    served.verify().unwrap();
}
