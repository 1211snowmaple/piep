use super::*;
use crate::analysis::SuggestionSource;
use crate::library::WorkSave;

struct Temp(std::path::PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn shelf() -> (Temp, Library) {
    let root = std::env::temp_dir().join(format!("piep-suggest-{}", LibraryId::now_v7()));
    let library = Library::create(&root.join("shelf")).unwrap();
    (Temp(root), library)
}

/// 同じ作者の pixiv の小説を保存し、保存の後と同じく本文リンクを取り直す。
fn save(library: &Library, key: &str, title: &str, text: &str) -> LibraryId {
    let saved = library
        .save_work(WorkSave {
            request: LibraryId::now_v7(),
            provider: "pixiv",
            key,
            route: "test",
            data: &serde_json::json!({
                "detail": {"title": title, "user": {"id": 77, "name": "試験の作者"},
                           "tags": {"tags": [{"tag": "雨"}, {"tag": "連作"}]}},
                "text": text,
            }),
            assets: vec![],
        })
        .unwrap();
    library.refresh_shelf_work_links(saved.entity_id).unwrap();
    saved.entity_id
}

fn next_link(key: &str) -> String {
    format!("本文です。\n次の話 https://www.pixiv.net/novel/show.php?id={key}\n")
}

/// 前編 → 中編 → 後編と、本文のリンクでつながった三作。
fn chain(library: &Library) -> [LibraryId; 3] {
    [
        save(library, "101", "雨の話 前編", &next_link("102")),
        save(library, "102", "雨の話 中編", &next_link("103")),
        save(library, "103", "雨の話 後編", "おしまい。"),
    ]
}

fn links_from(library: &Library, work: LibraryId) -> Vec<(LibraryId, String)> {
    let conn = library.reader().unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT l.to_work_id,l.status FROM work_links l WHERE l.from_work_id=?1
             AND EXISTS(SELECT 1 FROM link_evidence e WHERE e.link_id=l.id)",
        )
        .unwrap();
    let rows = stmt
        .query_map([work.as_bytes().as_slice()], |r| {
            Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, String>(1)?))
        })
        .unwrap()
        .map(|row| {
            let (to, status) = row.unwrap();
            (LibraryId::from_slice(&to).unwrap(), status)
        })
        .collect();
    rows
}

#[test]
fn saving_a_work_records_the_links_in_its_body_and_drops_them_when_they_go() {
    let (_temp, library) = shelf();
    let [first, second, _] = chain(&library);
    assert_eq!(
        links_from(&library, first),
        vec![(second, "observed".to_string())]
    );

    // 改稿でリンクが消えたら、本文から拾った関係も消える。
    let again = save(&library, "101", "雨の話 前編", "リンクのない本文。");
    assert_eq!(again, first);
    assert!(links_from(&library, first).is_empty());
    let left: i64 = library
        .reader()
        .unwrap()
        .query_row(
            "SELECT count(*) FROM work_links WHERE from_work_id=?1",
            [first.as_bytes().as_slice()],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(left, 0, "根拠の無くなった関係は残さない");
}

#[test]
fn links_to_works_not_on_the_shelf_point_at_a_placeholder_work() {
    let (_temp, library) = shelf();
    let first = save(&library, "201", "一話", &next_link("999"));
    let links = links_from(&library, first);
    assert_eq!(links.len(), 1);
    let corpus = ShelfSuggestions::load(&library).unwrap();
    // 棚に無い作品は作業用の表の作品にならない（リンクだけが残る）。
    assert!(corpus.id_of(links[0].0).is_none());
    assert!(corpus.id_of(first).is_some());
}

#[test]
fn a_seed_suggestion_follows_the_body_links_and_accepting_it_makes_a_collection() {
    let (_temp, library) = shelf();
    let works = chain(&library);
    let suggestion = library
        .seed_collection_suggestion(&works[..1], None)
        .unwrap();
    let found: Vec<_> = suggestion
        .members
        .iter()
        .map(|member| member.work.clone().unwrap().parse::<LibraryId>().unwrap())
        .collect();
    for work in &works {
        assert!(found.contains(work), "{work} が候補に無い: {found:?}");
    }
    assert!(suggestion.members.iter().all(|member| {
        let json = serde_json::to_value(member).unwrap();
        json.get("corpusKey").is_none() && json.get("workId").is_none()
    }));
    assert_eq!(suggestion.state, "pending");

    let pending = library
        .collection_suggestion_views(Some("pending"))
        .unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, suggestion.id);

    let collection = library
        .accept_collection_suggestion_view(&AcceptCollectionSuggestionInput {
            suggestion_id: suggestion.id.clone(),
            name: Some("雨の連作".to_string()),
            collection_kind: None,
            member_keys: None,
            collection: None,
        })
        .unwrap();
    let detail = library.collection_detail(collection).unwrap();
    assert_eq!(detail.summary.name, "雨の連作");
    assert_eq!(detail.members.len(), works.len());
    assert!(library
        .collection_suggestion_views(Some("pending"))
        .unwrap()
        .is_empty());
    let accepted = library
        .collection_suggestion_views(Some("accepted"))
        .unwrap();
    assert_eq!(accepted.len(), 1);
    // 採った候補は、もう一度は採れない。
    assert!(library
        .accept_collection_suggestion_view(&AcceptCollectionSuggestionInput {
            suggestion_id: suggestion.id,
            name: None,
            collection_kind: None,
            member_keys: None,
            collection: None,
        })
        .is_err());
}

#[test]
fn accepting_again_after_a_stop_reuses_the_collection() {
    let (_temp, library) = shelf();
    let works = chain(&library);
    let suggestion = library
        .seed_collection_suggestion(&works[..1], None)
        .unwrap();
    let accept = || {
        library.accept_collection_suggestion_view(&AcceptCollectionSuggestionInput {
            suggestion_id: suggestion.id.clone(),
            name: Some("雨の連作".to_string()),
            collection_kind: None,
            member_keys: None,
            collection: None,
        })
    };
    let first = accept().unwrap();
    // コレクションを作ったあと、提案の状態を書く前に止まった形へ戻す。
    library
        .conn
        .lock()
        .unwrap()
        .execute("UPDATE collection_suggestions SET decision='pending'", [])
        .unwrap();

    assert_eq!(accept().unwrap(), first);
    assert_eq!(
        library.collection_detail(first).unwrap().members.len(),
        works.len()
    );
    let collections: i64 = library
        .reader()
        .unwrap()
        .query_row("SELECT count(*) FROM collections", [], |r| r.get(0))
        .unwrap();
    assert_eq!(collections, 1);
}

#[test]
fn rejecting_remembers_the_pairs() {
    let (_temp, library) = shelf();
    let works = chain(&library);
    let pairs = |library: &Library| -> i64 {
        library
            .reader()
            .unwrap()
            .query_row("SELECT count(*) FROM collection_pair_feedback", [], |r| {
                r.get(0)
            })
            .unwrap()
    };
    assert_eq!(pairs(&library), 0);

    let second = library
        .seed_collection_suggestion(&works[..1], None)
        .unwrap();
    let keys: Vec<WorkKey> = second
        .members
        .iter()
        .map(|member| WorkKey {
            source: member.source.clone(),
            source_id: member.source_id.clone(),
        })
        .collect();
    assert!(library
        .reject_collection_suggestion_view(&second.id, Some(&keys))
        .unwrap());
    assert!(pairs(&library) > 0);
    assert_eq!(
        library
            .collection_suggestion_views(Some("rejected"))
            .unwrap()
            .len(),
        1
    );
    assert!(!library
        .reject_collection_suggestion_view(&second.id, None)
        .unwrap());
}

/// 三作の候補から一作を外して断ると、残した二作の組だけを覚える。取り消せば何も残らない。
#[test]
fn a_partial_rejection_spares_the_unselected_work_and_can_be_undone() {
    let (_temp, library) = shelf();
    let works = chain(&library);
    let swept = |library: &Library| {
        let bundles = library.sweep_collection_suggestions().unwrap().bundles;
        bundles.into_iter().find(|bundle| bundle.members.len() == 3)
    };
    let bundle = swept(&library).expect("三作の候補が出ること");
    let keys: Vec<WorkKey> = bundle.members[..2]
        .iter()
        .map(|member| WorkKey {
            source: member.source.clone(),
            source_id: member.source_id.clone(),
        })
        .collect();
    let spared: LibraryId = bundle.members[2].work.as_deref().unwrap().parse().unwrap();
    let pairs = |library: &Library| -> Vec<(LibraryId, LibraryId, String)> {
        let conn = library.reader().unwrap();
        let mut rows = conn
            .prepare("SELECT left_work_id,right_work_id,decision FROM collection_pair_feedback")
            .unwrap();
        let rows = rows
            .query_map([], |r| {
                Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?, r.get(2)?))
            })
            .unwrap();
        rows.map(|row| {
            let (left, right, decision) = row.unwrap();
            let id = |bytes: &[u8]| LibraryId::from_slice(bytes).unwrap();
            (id(&left), id(&right), decision)
        })
        .collect()
    };

    assert!(library
        .reject_collection_suggestion_view(&bundle.id, Some(&keys))
        .unwrap());
    let kept = pairs(&library);
    assert_eq!(kept.len(), 1);
    assert!(kept[0].0 != spared && kept[0].1 != spared);
    assert_eq!(kept[0].2, "reject");
    assert!(swept(&library).is_none(), "断った組を含む候補は出さない");

    assert!(library
        .restore_collection_suggestion_view(&bundle.id)
        .unwrap());
    assert!(pairs(&library).is_empty());
    assert!(!library
        .restore_collection_suggestion_view(&bundle.id)
        .unwrap());
    let again = swept(&library).expect("取り消したら、また候補に出ること");
    assert_eq!(again.id, bundle.id);
    assert_eq!(works.len(), 3);
}

/// 保留と直しかけの候補は、片付けても走査し直しても残り、棚を開き直しても読める。
#[test]
fn a_held_or_edited_candidate_survives_closing_and_sweeping_again() {
    let (temp, library) = shelf();
    chain(&library);
    let swept = library.sweep_collection_suggestions().unwrap().bundles;
    let bundle = swept.iter().find(|b| b.members.len() == 3).unwrap();
    let key = |index: usize| WorkKey {
        source: bundle.members[index].source.clone(),
        source_id: bundle.members[index].source_id.clone(),
    };
    let draft = SuggestionDraft {
        name: "雨の三部作".into(),
        order: vec![key(1), key(0), key(2)],
        excluded: vec![key(2)],
    };
    assert!(library
        .save_suggestion_review(&bundle.id, true, Some(&draft))
        .unwrap());
    library.dismiss_swept_collection_suggestions().unwrap();
    let again = library.sweep_collection_suggestions().unwrap().bundles;
    assert!(again.iter().any(|b| b.id == bundle.id && b.held));

    let root = temp.0.join("shelf");
    let kept = |library: &Library| {
        let all = library.collection_suggestion_views(None).unwrap();
        all.into_iter().find(|b| b.id == bundle.id)
    };
    drop(library);
    let library = Library::open(&root).unwrap();
    let found = kept(&library).expect("開き直しても残ること");
    assert!(found.held);
    assert_eq!(found.draft.as_ref(), Some(&draft));

    // 外しても取り消せば、直しかけのまま戻る。
    assert!(library
        .reject_collection_suggestion_view(&bundle.id, None)
        .unwrap());
    assert!(!library
        .save_suggestion_review(&bundle.id, false, None)
        .unwrap());
    assert!(library
        .restore_collection_suggestion_view(&bundle.id)
        .unwrap());
    assert_eq!(kept(&library).unwrap().draft.as_ref(), Some(&draft));

    // 保留をやめて直しも戻せば、ふつうの候補になり、片付けると消える。
    assert!(library
        .save_suggestion_review(&bundle.id, false, None)
        .unwrap());
    library.dismiss_swept_collection_suggestions().unwrap();
    assert!(kept(&library).is_none());
}

/// 前編・後編のコレクションに、候補から中編だけを足す。手で決めた並びと名前は変わらない。
#[test]
fn a_candidate_can_fill_the_gap_of_an_existing_collection_and_is_not_offered_again() {
    let (_temp, library) = shelf();
    let [first, middle, last] = chain(&library);
    let extra = save(&library, "900", "手で入れた作品", "本文。");
    let collection = LibraryId::now_v7();
    library
        .edit_collection(
            LibraryId::now_v7(),
            collection,
            CollectionEdit::Create {
                title: "雨の本棚".into(),
                description: None,
                ordered: true,
                works: vec![extra, first, last],
            },
        )
        .unwrap();
    let full = |library: &Library| {
        let bundles = library.sweep_collection_suggestions().unwrap().bundles;
        bundles.into_iter().find(|b| b.members.len() == 3)
    };
    let bundle = full(&library).expect("足りない作品のある候補は出ること");
    assert_eq!(bundle.overlaps.len(), 1);
    assert_eq!(bundle.overlaps[0].name, "雨の本棚");
    assert_eq!(
        bundle.overlaps[0].shared,
        [first.to_string(), last.to_string()]
    );

    let target = library
        .accept_collection_suggestion_view(&AcceptCollectionSuggestionInput {
            suggestion_id: bundle.id.clone(),
            name: None,
            collection_kind: None,
            member_keys: None,
            collection: Some(collection.to_string()),
        })
        .unwrap();
    assert_eq!(target, collection);
    let conn = library.reader().unwrap();
    let order: Vec<Vec<u8>> = conn
        .prepare("SELECT work_id FROM collection_members WHERE collection_id=?1 ORDER BY position")
        .unwrap()
        .query_map([collection.as_bytes().as_slice()], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    let expected = [extra, first, middle, last].map(|w| w.as_bytes().to_vec());
    assert_eq!(order, expected);
    let count: i64 = conn
        .query_row("SELECT count(*) FROM collections", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, 1);
    drop(conn);

    let again = library.sweep_collection_suggestions().unwrap().bundles;
    assert!(
        again.iter().all(|b| b.track != "sequence"),
        "すべて入っている続き物は、もう出さない"
    );
}

#[test]
fn sweeping_the_shelf_finds_the_linked_works_and_closing_drops_only_the_swept_drafts() {
    let (_temp, library) = shelf();
    let works = chain(&library);
    let seed = library
        .seed_collection_suggestion(&works[..1], None)
        .unwrap();
    let result = library.sweep_collection_suggestions().unwrap();
    let swept: Vec<_> = result
        .bundles
        .iter()
        .filter(|bundle| bundle.origin == "sweep")
        .collect();
    assert!(
        swept.iter().any(|bundle| bundle.members.len() >= 2),
        "リンクでつながった作品が束にならない: {:?}",
        result
            .bundles
            .iter()
            .map(|b| b.members.len())
            .collect::<Vec<_>>()
    );
    assert!(swept
        .iter()
        .flat_map(|bundle| &bundle.members)
        .all(|member| member.work.is_some()));
    // 走査し直しても同じ候補が二重にならない。
    let again = library.sweep_collection_suggestions().unwrap();
    assert_eq!(
        again.bundles.iter().filter(|b| b.origin == "sweep").count(),
        swept.len()
    );
    assert_eq!(
        library.dismiss_swept_collection_suggestions().unwrap(),
        swept.len()
    );
    let left = library
        .collection_suggestion_views(Some("pending"))
        .unwrap();
    assert_eq!(left.len(), 1, "種から作った候補は残る");
    assert_eq!(left[0].id, seed.id);
}

#[test]
fn additions_and_names_are_proposed_from_the_collection_on_the_shelf() {
    let (_temp, library) = shelf();
    let works = chain(&library);
    let collection = LibraryId::now_v7();
    library
        .edit_collection(
            LibraryId::now_v7(),
            collection,
            CollectionEdit::Create {
                title: "雨の束".to_string(),
                description: None,
                ordered: true,
                works: works[..2].to_vec(),
            },
        )
        .unwrap();
    let additions = library.collection_additions_on_shelf(collection).unwrap();
    for candidate in &additions.candidates {
        let work = candidate
            .work
            .as_deref()
            .unwrap()
            .parse::<LibraryId>()
            .unwrap();
        assert!(!works[..2].contains(&work), "入っている作品は候補にしない");
        let json = serde_json::to_value(candidate).unwrap();
        assert!(json.get("corpusKey").is_none() && json.get("workId").is_none());
    }
    assert!(
        additions
            .candidates
            .iter()
            .any(|candidate| candidate.work.as_deref() == Some(works[2].to_string().as_str())),
        "中編からリンクされた後編が候補に無い"
    );

    let naming = library
        .collection_naming_works_on_shelf(collection)
        .unwrap();
    assert_eq!(naming.len(), 2);
    let names = library
        .collection_name_proposals_on_shelf(collection)
        .unwrap();
    assert!(
        names.iter().any(|name| name.name == "雨の束"),
        "今の名前も案に残す"
    );
    assert!(!library.sample_naming_works_on_shelf().is_err());
}

#[test]
fn collection_suggestions_match_the_baseline() {
    let (_temp, library) = shelf();
    let first = save(
        &library,
        "101",
        "雨の街を旅する手紙の物語 前編",
        &next_link("102"),
    );
    save(
        &library,
        "102",
        "雨の街を旅する手紙の物語 中編",
        &next_link("103"),
    );
    save(
        &library,
        "103",
        "雨の街を旅する手紙の物語 後編",
        "おしまい。",
    );
    save(
        &library,
        "104",
        "【お知らせ】雨の街を旅する手紙の物語",
        &next_link("101"),
    );
    let collection = LibraryId::now_v7();
    library
        .edit_collection(
            LibraryId::now_v7(),
            collection,
            CollectionEdit::Create {
                title: "雨の束".into(),
                description: None,
                ordered: true,
                works: vec![first],
            },
        )
        .unwrap();
    let corpus = ShelfSuggestions::load(&library).unwrap();

    // 共通化前の候補・順序・根拠。リンクのある告知も候補から外れる。
    let seed =
        crate::analysis::seed_suggestion_plan(&corpus, &[corpus.id_of(first).unwrap()], None)
            .unwrap();
    assert_eq!(seed.evidence_summary, "本文のリンクで3作がつながっています");
    assert_eq!(
        seed.members
            .iter()
            .map(|member| (member.source_id.as_str(), member.evidence[0].label.as_str()))
            .collect::<Vec<_>>(),
        [
            ("101", "選択した基準作品"),
            ("102", "本文・キャプションの直接リンク（continues_to）"),
            ("103", "本文のリンクを2回たどってつながる"),
        ]
    );

    let additions =
        crate::analysis::collection_additions(&corpus, &collection.to_string()).unwrap();
    assert_eq!(additions.eligible_count, 2);
    assert_eq!(
        additions
            .candidates
            .iter()
            .map(|work| (
                work.source_id.as_str(),
                work.reason.as_str(),
                work.confidence
            ))
            .collect::<Vec<_>>(),
        [
            (
                "102",
                "このコレクションの作品から、本文やキャプションでリンクされています",
                0.94
            ),
            ("103", "同じ作者の、題名の付け方が同じ作品です", 0.88),
        ]
    );

    // 走査では別版を同じ作品として畳み、本文が長い元の版を残す。
    save(
        &library,
        "105",
        "【サンプル】雨の街を旅する手紙の物語 前編",
        "冒頭。",
    );
    let corpus = ShelfSuggestions::load(&library).unwrap();
    let sweep = crate::analysis::sweep_plan(&corpus).unwrap();
    assert_eq!(sweep.prepared.len(), 1);
    let bundle = &sweep.prepared[0];
    assert_eq!(bundle.track, "sequence");
    assert_eq!(bundle.evidence, "本文のリンクで3作がつながっています");
    assert_eq!(
        bundle
            .members
            .iter()
            .map(|member| member.source_id.as_str())
            .collect::<Vec<_>>(),
        ["101", "102", "103"]
    );
}

#[test]
fn the_working_tables_see_the_shelf_text() {
    let (_temp, library) = shelf();
    let [first, ..] = chain(&library);
    let corpus = ShelfSuggestions::load(&library).unwrap();
    let id = corpus.id_of(first).unwrap();
    assert_eq!(corpus.work(id), Some(first));
    assert!(corpus.plain_text(id).unwrap().contains("本文です"));
    let works: i64 = corpus
        .corpus()
        .unwrap()
        .query_row("SELECT count(*) FROM works", [], |r| r.get(0))
        .unwrap();
    assert_eq!(works, 3);
    let links: i64 = corpus
        .corpus()
        .unwrap()
        .query_row("SELECT count(*) FROM work_links", [], |r| r.get(0))
        .unwrap();
    assert_eq!(links, 2);
}
