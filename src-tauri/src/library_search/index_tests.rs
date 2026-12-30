use super::super::TextSearch;
use super::*;
use crate::library::{
    Capture, CapturedAttachment, EntityKind, SourceBody, TagProvenance, TagUpdate, UserTag,
    WorkListQuery, WorkSort,
};
use piep_mobile_api::MobileWorkSort;
use serde_json::json;
use std::collections::BTreeMap;
use std::path::PathBuf;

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

fn capture(key: &str, title: &str, body: &str, acquired: i64) -> Capture {
    Capture {
        acquired_at: Some(acquired),
        request_id: LibraryId::now_v7(),
        provider: "pixiv".into(),
        external_key: key.into(),
        kind: EntityKind::Work,
        route: "test".into(),
        raw: serde_json::to_vec(&json!({"key": key, "body": body}))
            .unwrap()
            .into(),
        metadata: BTreeMap::from([
            ("title".into(), json!(title)),
            ("author_name".into(), json!("作者")),
            ("caption".into(), json!("")),
            ("tags".into(), json!(["物語"])),
        ]),
        field_states: BTreeMap::new(),
        body: Some(body.into()),
        media: vec![],
        attachments: vec![],
    }
}

fn found(library: &Library, query: &str) -> Vec<LibraryId> {
    let page = library
        .search_works(
            &TextSearch::current(query),
            &WorkListQuery {
                sort: WorkSort::Relevance,
                ..Default::default()
            },
        )
        .unwrap()
        .page;
    assert!(page.next.is_none());
    page.items.into_iter().map(|card| card.id).collect()
}

#[test]
fn a_word_does_not_match_across_the_border_of_two_tags_through_their_readings() {
    let temp = Temp(std::env::temp_dir().join(format!("piep-search-tags-{}", LibraryId::now_v7())));
    let library = Library::create(&temp.0).unwrap();
    let mut tagged = capture("1", "一", "本文", 1_000);
    tagged.metadata.insert("tags".into(), json!(["雨", "雪"]));
    let work = library.capture(tagged).unwrap().entity_id;
    library.sync_search_index(&mut |_, _| {}).unwrap();
    // 一つのタグの読みには当たる。
    assert_eq!(found(&library, "あめ"), vec![work]);
    assert_eq!(found(&library, "ゆき"), vec![work]);
    // 二つのタグの読みをつないだ「あめゆき」の境目の「めゆ」には当たらない。
    assert_eq!(found(&library, "めゆ"), Vec::<LibraryId>::new());
}

#[test]
fn the_index_follows_saves_tags_and_removals_and_rebuilds_when_lost() {
    let temp =
        Temp(std::env::temp_dir().join(format!("piep-search-index-{}", LibraryId::now_v7())));
    let library = Library::create(&temp.0).unwrap();
    let apple = library
        .capture(capture("1", "一", "林檎の話を書く", 1_000))
        .unwrap()
        .entity_id;
    let orange = library
        .capture(capture("2", "二", "蜜柑の話を書く", 2_000))
        .unwrap()
        .entity_id;
    let grape = library
        .capture(capture("3", "三", "葡萄", 3_000))
        .unwrap()
        .entity_id;
    let mut quiet = |_: usize, _: usize| {};

    let first = library.sync_search_index(&mut quiet).unwrap();
    assert!(first.reset);
    assert_eq!((first.indexed, first.removed, first.skipped), (3, 0, 0));
    assert_eq!(found(&library, "林檎"), vec![apple]);
    let mut both = found(&library, "話");
    both.sort();
    let mut expected = vec![apple, orange];
    expected.sort();
    assert_eq!(both, expected);
    assert_eq!(found(&library, "話 -林檎"), vec![orange]);

    // 変わっていなければ何もしない。
    let again = library.sync_search_index(&mut quiet).unwrap();
    assert_eq!(again, SearchIndexReport::default());

    // 利用者のタグは文書に入る。付けた作品だけを作り直す。
    library
        .replace_user_tags(TagUpdate {
            request_id: LibraryId::now_v7(),
            work: grape,
            user: library.id,
            expected_generation: 0,
            tags: vec![UserTag {
                name: "果物".into(),
                provenance: TagProvenance::Manual,
            }],
        })
        .unwrap();
    assert!(
        found(&library, "果物").is_empty(),
        "同期の前は古い文書のまま"
    );
    let tagged = library.sync_search_index(&mut quiet).unwrap();
    assert_eq!(tagged.indexed, 1);
    assert_eq!(found(&library, "果物"), vec![grape]);

    // 改稿した作品は、新しい本文で引ける。古い本文の語ではもう出ない。
    library
        .capture(capture("2", "二", "檸檬の話を書く", 4_000))
        .unwrap();
    let revised = library.sync_search_index(&mut quiet).unwrap();
    assert_eq!(revised.indexed, 1);
    assert!(found(&library, "蜜柑").is_empty());
    assert_eq!(found(&library, "檸檬"), vec![orange]);

    // 棚にない作品の文書は消す。
    library
        .conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO search_documents(work_id,recipe) VALUES(?1,?2)",
            params![LibraryId::now_v7().as_bytes().as_slice(), RECIPE],
        )
        .unwrap();
    let pruned = library.sync_search_index(&mut quiet).unwrap();
    assert_eq!((pruned.removed, pruned.indexed), (1, 0));

    // 索引の場所が消えたら、空から作り直す。
    let storage = library.search_storage();
    crate::search_engine::tantivy_index::release_runtime(&storage.join("history"));
    crate::search_engine::tantivy_index::release_runtime(&storage);
    std::fs::remove_dir_all(&storage).unwrap();
    let rebuilt = library.sync_search_index(&mut quiet).unwrap();
    assert!(rebuilt.reset);
    assert_eq!(rebuilt.indexed, 3);
    assert_eq!(found(&library, "檸檬"), vec![orange]);
    assert_eq!(found(&library, "果物"), vec![grape]);
    crate::search_engine::tantivy_index::release_runtime(&temp.0.join("derived"));
}

#[test]
fn a_new_copy_of_the_shelf_takes_over_the_index_and_rebuilds_only_what_changed() {
    let temp = |name: &str| {
        Temp(std::env::temp_dir().join(format!("piep-search-{name}-{}", LibraryId::now_v7())))
    };
    let (desktop, old, new) = (temp("desktop"), temp("old"), temp("new"));
    let mut quiet = |_: usize, _: usize| {};
    let source = Library::create(&desktop.0).unwrap();
    let kept = source
        .capture(capture("1", "一", "林檎の話を書く", 1_000))
        .unwrap()
        .entity_id;
    let revised = source
        .capture(capture("2", "二", "蜜柑の話を書く", 2_000))
        .unwrap()
        .entity_id;
    // 送り手の索引の記録は、台帳と一緒に写しへ届く。写しの索引とは鍵も世代も違う。
    source.sync_search_index(&mut quiet).unwrap();
    source.backup(&old.0).unwrap();
    let previous = Library::open(&old.0).unwrap();
    assert!(previous.sync_search_index(&mut quiet).unwrap().reset);

    source
        .capture(capture("2", "二", "檸檬の話を書く", 3_000))
        .unwrap();
    source.sync_search_index(&mut quiet).unwrap();
    source.backup(&new.0).unwrap();
    let library = Library::open(&new.0).unwrap();
    assert!(library.take_search_index(&previous).unwrap());
    let report = library.sync_search_index(&mut quiet).unwrap();
    assert!(!report.reset && !report.history.reset);
    assert_eq!((report.indexed, report.history.indexed), (1, 1));
    assert_eq!(found(&library, "林檎"), vec![kept]);
    assert_eq!(found(&library, "檸檬"), vec![revised]);
    assert!(found(&library, "蜜柑").is_empty());

    // 渡したあとの写しに索引は無い。二度目は何も移さず、受け取った索引を残す。
    assert!(!library.take_search_index(&previous).unwrap());
    assert_eq!(
        library.sync_search_index(&mut quiet).unwrap(),
        SearchIndexReport::default()
    );
    assert!(previous.sync_search_index(&mut quiet).unwrap().reset);
    assert_eq!(found(&previous, "蜜柑"), vec![revised]);
}

#[test]
fn a_corrupt_index_invalidates_its_generation_and_rebuilds() {
    for (open_before_sync, remove_meta) in [(true, false), (false, false), (false, true)] {
        let temp =
            Temp(std::env::temp_dir().join(format!("piep-search-corrupt-{}", LibraryId::now_v7())));
        let library = Library::create(&temp.0).unwrap();
        let work = library
            .capture(capture("1", "一", "林檎の話を書く", 1_000))
            .unwrap()
            .entity_id;
        let mut quiet = |_: usize, _: usize| {};
        library.sync_search_index(&mut quiet).unwrap();
        assert_eq!(found(&library, "林檎"), vec![work]);
        let storage = library.search_storage();
        let index_root = storage.join("search-index");
        let marker_path = tantivy_index::generation_path(&storage);
        let generation = std::fs::read(&marker_path).unwrap();

        tantivy_index::release_runtime(&storage);
        let meta_path = index_root
            .join(tantivy_index::index_format_version())
            .join("meta.json");
        if remove_meta {
            std::fs::remove_file(meta_path).unwrap();
        } else {
            std::fs::write(meta_path, b"{").unwrap();
        }
        if open_before_sync {
            // 検索が先に索引を開いた場合も、次の同期で作り直す。
            assert!(found(&library, "林檎").is_empty());
            assert!(!marker_path.exists(), "壊れた索引の世代が残っている");
        }

        let rebuilt = library.sync_search_index(&mut quiet).unwrap();
        assert!(rebuilt.reset);
        assert_eq!(rebuilt.indexed, 1);
        assert!(!rebuilt.history.reset);
        assert_ne!(std::fs::read(&marker_path).unwrap(), generation);
        assert_eq!(found(&library, "林檎"), vec![work]);
        tantivy_index::release_runtime(&storage);
        assert_eq!(
            library.sync_search_index(&mut quiet).unwrap(),
            SearchIndexReport::default()
        );
    }
}

#[test]
fn search_results_page_by_relevance_and_combine_with_filters_and_sorts() {
    use crate::library::{UserStateChange, WorkFilter, WorkSort};
    let temp = Temp(std::env::temp_dir().join(format!("piep-search-list-{}", LibraryId::now_v7())));
    let library = Library::create(&temp.0).unwrap();
    // 林檎の回数を変えて関連度に差をつける。偶数番はお気に入りにする。
    let mut works = Vec::new();
    for i in 0..12 {
        let body = format!("{}蜜柑", "林檎の歌。".repeat(i + 1));
        let title = format!("題{:02}", 11 - i);
        let work = library
            .capture(capture(&i.to_string(), &title, &body, 1_000 + i as i64))
            .unwrap()
            .entity_id;
        if i % 2 == 0 {
            library
                .set_user_state(
                    LibraryId::now_v7(),
                    work,
                    library.id,
                    0,
                    UserStateChange {
                        favorite: Some(true),
                        watching: None,
                    },
                )
                .unwrap();
        }
        works.push(work);
    }
    library
        .capture(capture("other", "別", "葡萄だけ", 9_000))
        .unwrap();
    library.sync_search_index(&mut |_, _| {}).unwrap();
    let mut ranked = library.matching_documents("林檎").unwrap();
    ranked.sort_by(|(a_key, a), (b_key, b)| b.total_cmp(a).then(a_key.cmp(b_key)));
    let expected: Vec<_> = {
        let conn = library.reader().unwrap();
        let mut work = conn
            .prepare("SELECT work_id FROM search_documents WHERE doc_key=?1")
            .unwrap();
        ranked
            .into_iter()
            .map(|(key, _)| {
                let id: Vec<u8> = work.query_row([key], |row| row.get(0)).unwrap();
                library_id(&id).unwrap()
            })
            .collect()
    };
    assert_eq!(expected.len(), 12);

    // 関連度の順で 5 件ずつ読み、続きの位置で抜けも重なりもなくつながる。
    let mut query = WorkListQuery {
        sort: WorkSort::Relevance,
        limit: 5,
        ..Default::default()
    };
    let mut paged = Vec::new();
    let mut scores = Vec::new();
    loop {
        let page = library
            .search_works(&TextSearch::current("林檎"), &query)
            .unwrap()
            .page;
        if query.after.is_none() {
            assert_eq!(page.total, Some(12));
        }
        paged.extend(page.items.iter().map(|card| card.id));
        if let Some(next) = &page.next {
            if let crate::library::SortValue::Number(bits) = next.value {
                scores.push(f64::from_bits(bits as u64));
            }
        }
        match page.next {
            Some(next) => query.after = Some(next),
            None => break,
        }
    }
    assert_eq!(paged, expected, "索引の関連度の順と同じ");
    assert!(scores.windows(2).all(|pair| pair[0] >= pair[1]));

    // 絞り込みと組み合わせる。
    let favorites = library
        .search_works(
            &TextSearch::current("林檎"),
            &WorkListQuery {
                sort: WorkSort::Relevance,
                limit: 50,
                filter: WorkFilter {
                    favorite: Some(true),
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap()
        .page;
    let want: Vec<LibraryId> = expected
        .iter()
        .copied()
        .filter(|work| works.iter().position(|w| w == work).unwrap() % 2 == 0)
        .collect();
    assert_eq!(favorites.total, Some(6));
    assert_eq!(
        favorites.items.iter().map(|c| c.id).collect::<Vec<_>>(),
        want
    );

    // ほかの鍵で並べるときは一致が絞り込みになる。題の昇順で、別の作品は入らない。
    let by_title = library
        .search_works(
            &TextSearch::current("林檎"),
            &WorkListQuery {
                sort: WorkSort::Field(MobileWorkSort::Title),
                descending: false,
                limit: 4,
                ..Default::default()
            },
        )
        .unwrap()
        .page;
    assert_eq!(by_title.total, Some(12));
    let titles: Vec<&str> = by_title.items.iter().map(|c| c.title.as_str()).collect();
    assert_eq!(titles, ["題00", "題01", "題02", "題03"]);

    // 一致がなければ空。関連度の順は本文の検索の外では使えない。
    let none = library
        .search_works(&TextSearch::current("檸檬"), &WorkListQuery::default())
        .unwrap()
        .page;
    assert_eq!((none.total, none.items.len()), (Some(0), 0));
    assert!(library
        .list_works(&WorkListQuery {
            sort: WorkSort::Relevance,
            ..Default::default()
        })
        .is_err());
    crate::search_engine::tantivy_index::release_runtime(&temp.0.join("derived"));
}

/// 保存のたびの少しずつの同期で、セグメントが保存の数だけたまらない。
///
/// 以前は少しずつの同期も排他の書き手で書いて捨てていた。tantivy の書き手は捨てると
/// 統合を打ち切るので、統合が一度も終わらず、実際の棚では1文書のセグメントが4千個たまった。
#[test]
fn small_syncs_let_merges_finish_instead_of_piling_up_segments() {
    let temp =
        Temp(std::env::temp_dir().join(format!("piep-search-merge-{}", LibraryId::now_v7())));
    let library = Library::create(&temp.0).unwrap();
    // 棚の根は正規化した形なので、同じ書き手を見るには棚が使う場所をそのまま使う。
    let storage = library.search_storage();
    library
        .capture(capture("0", "はじまり", "最初の本文", 1_000))
        .unwrap();
    library.sync_search_index(&mut |_, _| {}).unwrap();
    const SAVES: usize = 24;
    for index in 1..=SAVES {
        let key = index.to_string();
        library
            .capture(capture(
                &key,
                "続き",
                &format!("灯台{index}の本文"),
                1_000 + index as i64,
            ))
            .unwrap();
        let report = library.sync_search_index(&mut |_, _| {}).unwrap();
        assert_eq!(report.indexed, 1);
    }
    // 少しずつの同期は使い回す書き手で書いている。
    assert!(crate::search_engine::tantivy_index::ordinary_writer_is_cached(&storage).unwrap());
    crate::search_engine::tantivy_index::release_runtime(&storage);
    let segments = crate::search_engine::tantivy_index::searchable_segment_count(&storage).unwrap();
    assert!(
        segments < SAVES / 2,
        "{SAVES} 回の保存で {segments} 個のセグメントが残った（統合が終わっていない）"
    );
    // 統合しても文書は欠けない。
    assert_eq!(found(&library, "続き").len(), SAVES);
}

#[test]
fn the_list_counts_the_text_of_attachments_without_changing_the_source_length() {
    let temp =
        Temp(std::env::temp_dir().join(format!("piep-search-attached-{}", LibraryId::now_v7())));
    let library = Library::create(&temp.0).unwrap();
    let mut post = capture("1", "添付の話", "", 1_000);
    post.provider = "fanbox".into();
    post.body = Some(SourceBody::FanboxBody(json!({
        "text": "挨拶",
        "files": [{"id": "f1", "name": "本文", "extension": "txt"}],
    })));
    post.attachments = vec![CapturedAttachment {
        slot: "f1".into(),
        original_name: "本文_f1.txt".into(),
        mime_type: Some("text/plain".into()),
        bytes: "一行目。\n二行目。".as_bytes().to_vec().into(),
    }];
    let long = library.capture(post).unwrap().entity_id;
    let short = library.capture(capture("2", "短い話", "五文字です", 2_000));
    let short = short.unwrap().entity_id;
    let before = library.work_card(long).unwrap();
    assert_eq!(before.attached_length, 0);

    library.sync_search_index(&mut |_, _| {}).unwrap();
    let card = library.work_card(long).unwrap();
    assert_eq!(card.attached_length, 8);
    assert_eq!(card.text_length, before.text_length + 8);
    assert_eq!(card.source_text_length(), before.source_text_length());
    assert_eq!(library.work_card(short).unwrap().attached_length, 0);
    library
        .verify_work_list(&library.reader().unwrap())
        .unwrap();

    // 絞り込みと並べ替えも、足した後の数で引く。
    let list = |query: WorkListQuery| -> Vec<LibraryId> {
        let page = library.list_works(&query).unwrap();
        page.items.into_iter().map(|card| card.id).collect()
    };
    let mut long_only = WorkListQuery::default();
    long_only.filter.text_length.min = Some(8);
    assert_eq!(list(long_only), [long]);
    let by_length = WorkListQuery {
        sort: WorkSort::Field(MobileWorkSort::Length),
        ..Default::default()
    };
    assert_eq!(list(by_length), [long, short]);

    // 取り出しの版が古い記録だけを数え直す。
    let conn = library.conn.lock().unwrap();
    conn.execute("UPDATE attachment_text_stats SET text_length=1", [])
        .unwrap();
    drop(conn);
    library.sync_search_index(&mut |_, _| {}).unwrap();
    assert_eq!(library.work_card(long).unwrap().attached_length, 8);
    let conn = library.conn.lock().unwrap();
    conn.execute("UPDATE attachment_text_stats SET recipe=recipe+1", [])
        .unwrap();
    drop(conn);
    // 数え直した作品だけ、索引も作り直す。
    let report = library.sync_search_index(&mut |_, _| {}).unwrap();
    assert_eq!(report.indexed, 1);
    let conn = library.reader().unwrap();
    let counted: (i64, i64) = conn
        .query_row(
            "SELECT recipe,text_length FROM attachment_text_stats",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(counted, (crate::attachment::RECIPE, 8));
}

/// 画像の PDF から読み取った文字は控え、検索にも文字数にも入れる。ファイルが無くなれば控えも消す。
#[test]
fn text_recognized_from_a_scanned_attachment_is_kept_and_searchable() {
    use crate::pdf::{RecognizedLine, RecognizedPage, RecognizedPages};
    let temp =
        Temp(std::env::temp_dir().join(format!("piep-search-scanned-{}", LibraryId::now_v7())));
    let library = Library::create(&temp.0).unwrap();
    let dir = crate::pdf::fixture::temp_dir();
    let pdf = std::fs::read(crate::pdf::fixture::write_scanned_pdf(&dir)).unwrap();
    let mut post = capture("1", "画像の話", "", 1_000);
    post.provider = "fanbox".into();
    post.body = Some(SourceBody::FanboxBody(json!({
        "text": "挨拶",
        "files": [{"id": "f1", "name": "本文", "extension": "pdf"}],
    })));
    post.attachments = vec![CapturedAttachment {
        slot: "f1".into(),
        original_name: "本文_f1.pdf".into(),
        mime_type: Some("application/pdf".into()),
        bytes: pdf.into(),
    }];
    let work = library.capture(post).unwrap().entity_id;
    library.sync_search_index(&mut |_, _| {}).unwrap();

    // 読み取りの無い環境では、使える環境で開かれるのを待つ。
    let waiting: bool = library
        .reader()
        .unwrap()
        .query_row("SELECT waiting FROM attachment_text_stats", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(waiting, !crate::pdf::can_recognize());

    // 読み取った結果を決まった文に置き換え、どの環境でも同じように確かめる。
    let pages = RecognizedPages::from([(
        0,
        RecognizedPage {
            lines: vec![RecognizedLine {
                text: "灯台守の手紙".into(),
                left: 20.0,
                right: 80.0,
                bottom: 150.0,
                top: 160.0,
                vertical: false,
            }],
            broken: false,
        },
    )]);
    let conn = library.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO attachment_recognitions SELECT file_id,?1,?2 FROM snapshot_files WHERE role='attachment'
         ON CONFLICT(file_id) DO UPDATE SET recipe=excluded.recipe,pages_json=excluded.pages_json",
        rusqlite::params![
            crate::pdf::RECOGNITION_RECIPE,
            serde_json::to_string(&pages).unwrap()
        ],
    )
    .unwrap();
    conn.execute("UPDATE attachment_text_stats SET recipe=recipe+1", [])
        .unwrap();
    drop(conn);
    library.sync_search_index(&mut |_, _| {}).unwrap();
    assert_eq!(library.work_card(work).unwrap().attached_length, 6);
    assert_eq!(found(&library, "灯台守").len(), 1);

    let conn = library.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO attachment_recognitions VALUES(zeroblob(32),1,'{}')",
        [],
    )
    .unwrap();
    drop(conn);
    library.reclaim(Default::default()).unwrap();
    let kept: i64 = library
        .reader()
        .unwrap()
        .query_row("SELECT count(*) FROM attachment_recognitions", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(kept, 1);
}
