use super::*;
use crate::library::{
    Capture, CaptureResult, CapturedMedia, EditBlock, EditContent, EditRequest, EntityKind,
    UserStateChange,
};
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("piep-part-{}", LibraryId::now_v7()));
        fs::create_dir(&root).unwrap();
        Self(root)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        assert_eq!(self.0.parent(), Some(std::env::temp_dir().as_path()));
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn capture(library: &Library, key: &str, author: &str, series: Option<&str>) -> CaptureResult {
    capture_text(library, key, author, series, &format!("本文 {key}"))
}

fn capture_text(
    library: &Library,
    key: &str,
    author: &str,
    series: Option<&str>,
    text: &str,
) -> CaptureResult {
    let mut metadata = BTreeMap::from([
        ("title".into(), json!(format!("作品 {key}"))),
        ("author_key".into(), json!(author)),
        ("author_name".into(), json!(format!("作者 {author}"))),
        ("tags".into(), json!(["共通", format!("タグ {key}")])),
    ]);
    if let Some(series) = series {
        metadata.insert("series_id".into(), json!(series));
        metadata.insert("series_title".into(), json!("シリーズ"));
        metadata.insert("series_position".into(), json!(1));
    }
    library
        .capture(Capture {
            acquired_at: None,
            request_id: LibraryId::now_v7(),
            provider: "local".into(),
            external_key: key.into(),
            kind: EntityKind::Work,
            route: "test".into(),
            raw: format!("{{\"id\":\"{key}\"}}").into_bytes().into(),
            metadata,
            field_states: BTreeMap::new(),
            body: Some(text.to_owned().into()),
            media: vec![CapturedMedia {
                slot: "cover".into(),
                role: "cover".into(),
                source_key: Some(format!("cover-{key}")),
                source_url: Some(format!("https://example.test/cover-{key}.png")),
                quality: "original".into(),
                original_name: "cover.png".into(),
                mime_type: "image/png".into(),
                bytes: Some(format!("表紙 {key}").into_bytes().into()),
            }],
            attachments: vec![],
        })
        .unwrap()
}

fn edit(library: &Library, saved: &CaptureResult) -> LibraryId {
    let content = EditContent {
        format: "piep-edit-v1".into(),
        title: Some("直した題".into()),
        blocks: vec![EditBlock {
            id: LibraryId::now_v7(),
            ordinal: 0,
            kind: "paragraph".into(),
            text: Some("直した本文".into()),
            attrs: json!({}),
            media_slot: None,
        }],
        media: vec![],
        provenance: None,
    };
    library
        .save_edit(EditRequest {
            request_id: LibraryId::now_v7(),
            work: saved.entity_id,
            user: library.id,
            base: saved.snapshot_id,
            parent: None,
            expected: 0,
            content: &content,
            activate: true,
        })
        .unwrap()
}

fn count(library: &Library, sql: &str) -> i64 {
    library
        .reader()
        .unwrap()
        .query_row(sql, [], |r| r.get(0))
        .unwrap()
}

#[test]
fn interrupted_publish_of_partial_copy_can_be_retried() {
    let temp = Temp::new();
    let source = Library::create(&temp.0.join("source")).unwrap();
    let saved = capture(&source, "1", "author", None);
    let destination = temp.0.join("partial");
    let copy = || source.copy_works(&[saved.entity_id], &destination);

    crate::library::publish::tests::interrupt_next_publish(PART_MARKER);
    assert!(matches!(copy(), Err(Error::Canceled)));
    assert!(!destination.exists());

    assert_eq!(copy().unwrap().added, 1);
    assert!(Library::is_part(&destination));
    assert!(Library::open(&destination).is_err());
    let part = Library::open_part(&destination).unwrap();
    assert_eq!(part.works(10).unwrap()[0].id, saved.entity_id);
    part.verify().unwrap();
}

fn edit_of(library: &Library, work: LibraryId) -> Option<LibraryId> {
    library
        .reader()
        .unwrap()
        .query_row(
            "SELECT edit_id FROM work_current_projection WHERE work_id=?1",
            [work.as_bytes().as_slice()],
            |r| r.get::<_, Option<Vec<u8>>>(0),
        )
        .unwrap()
        .map(|id| LibraryId::from_slice(&id).unwrap())
}

fn titles(library: &Library) -> Vec<String> {
    let mut titles: Vec<_> = library
        .works(100)
        .unwrap()
        .into_iter()
        .map(|w| w.title)
        .collect();
    titles.sort();
    titles
}

#[test]
fn an_author_archive_holds_only_their_works_and_opens_only_as_a_part() {
    let temp = Temp::new();
    let shelf = Library::create(&temp.0.join("shelf")).unwrap();
    let one = capture(&shelf, "1", "a", Some("s"));
    let two = capture(&shelf, "2", "a", None);
    capture(&shelf, "3", "b", None);
    let edited = edit(&shelf, &two);
    shelf
        .set_user_state(
            LibraryId::now_v7(),
            one.entity_id,
            shelf.id,
            0,
            UserStateChange {
                favorite: Some(true),
                watching: None,
            },
        )
        .unwrap();
    let destination = temp.0.join("archive");
    let outcome = shelf
        .copy_works(&[one.entity_id, two.entity_id], &destination)
        .unwrap();
    assert_eq!(
        outcome,
        PartTransfer {
            added: 2,
            ..PartTransfer::default()
        }
    );
    // 部分写しは棚としては開けない（復元で棚と入れ替える候補にならない）。
    assert!(Library::open(&destination).is_err());
    assert!(Library::is_part(&destination));
    assert!(!Library::is_part(&temp.0.join("shelf")));
    let part = Library::open_part(&destination).unwrap();
    assert!(part.verify().unwrap() > 0);
    assert_eq!(part.id, shelf.id);
    // 選んだ作品と、その作者・シリーズ・タグだけ。ほかの作者の作品や表紙は入らない。
    assert_eq!(titles(&part), ["作品 1", "直した題"]);
    assert_eq!(count(&part, "SELECT count(*) FROM people"), 1);
    assert_eq!(count(&part, "SELECT count(*) FROM series"), 1);
    assert_eq!(count(&part, "SELECT count(*) FROM works"), 2);
    assert_eq!(
        count(&part, "SELECT count(*) FROM tags"),
        3,
        "共通・タグ 1・タグ 2"
    );
    assert_eq!(count(&part, "SELECT count(*) FROM source_media"), 2);
    assert_eq!(
        part.current_snapshot(one.entity_id).unwrap(),
        one.snapshot_id
    );
    // 編集・お気に入りも写る。
    assert_eq!(edit_of(&part, two.entity_id), Some(edited));
    assert_eq!(
        count(
            &part,
            "SELECT count(*) FROM work_user_state WHERE favorite=1"
        ),
        1
    );
    drop(part);
    // 同じ場所にもう一度は作らない。途中の写しも残さない。
    assert!(shelf.copy_works(&[one.entity_id], &destination).is_err());
    let leftovers = fs::read_dir(&temp.0)
        .unwrap()
        .filter(|e| {
            e.as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".piep-part-")
        })
        .count();
    assert_eq!(leftovers, 0);
    shelf.verify().unwrap();
}

#[test]
fn works_removed_from_the_shelf_come_back_from_the_archive_as_they_were() {
    let temp = Temp::new();
    let shelf = Library::create(&temp.0.join("shelf")).unwrap();
    let one = capture(&shelf, "1", "a", Some("s"));
    let two = capture(&shelf, "2", "a", Some("s"));
    let edited = edit(&shelf, &two);
    let destination = temp.0.join("archive");
    shelf
        .copy_works(&[one.entity_id, two.entity_id], &destination)
        .unwrap();
    shelf
        .remove_work(LibraryId::now_v7(), two.entity_id, 1)
        .unwrap();
    assert_eq!(titles(&shelf), ["作品 1"]);
    let part = Library::open_part(&destination).unwrap();
    let outcome = shelf.merge_part(&part).unwrap();
    assert_eq!(
        outcome,
        PartTransfer {
            restored: 1,
            already: 1,
            ..PartTransfer::default()
        }
    );
    assert_eq!(titles(&shelf), ["作品 1", "直した題"]);
    assert_eq!(edit_of(&shelf, two.entity_id), Some(edited));
    shelf.verify().unwrap();
    // 二度目は何も足さない。
    let again = shelf.merge_part(&part).unwrap();
    assert_eq!(
        again,
        PartTransfer {
            already: 2,
            ..PartTransfer::default()
        }
    );
    shelf.verify().unwrap();
}

#[test]
fn an_older_copy_of_the_shelf_gains_new_works_but_not_ones_known_under_another_id() {
    let temp = Temp::new();
    let shelf = Library::create(&temp.0.join("shelf")).unwrap();
    capture(&shelf, "1", "a", None);
    // 作品を足す前の写し。同じ棚なので、ここへは取り込める。
    shelf.backup(&temp.0.join("older")).unwrap();
    let two = capture(&shelf, "2", "a", Some("s"));
    let three = capture(&shelf, "3", "c", None);
    let destination = temp.0.join("archive");
    shelf
        .copy_works(&[two.entity_id, three.entity_id], &destination)
        .unwrap();
    drop(shelf);
    let older = Library::open(&temp.0.join("older")).unwrap();
    // 識別子を取得元の鍵から決める前に、作品 3 を別の識別子で保存していた。足せない。
    let legacy = LibraryId::now_v7();
    {
        let conn = older.conn.lock().unwrap();
        let id = legacy.as_bytes().as_slice();
        conn.execute(
            "INSERT INTO entities(id,kind,created_at) VALUES(?1,'work',0)",
            [id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO external_identities VALUES('local','work','3',?1)",
            [id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO works(id,content_type) VALUES(?1,'unknown')",
            [id],
        )
        .unwrap();
    }
    let again = capture(&older, "3", "c", None);
    assert_eq!(again.entity_id, legacy);
    assert_ne!(again.entity_id, three.entity_id);
    let part = Library::open_part(&destination).unwrap();
    let outcome = older.merge_part(&part).unwrap();
    assert_eq!(
        outcome,
        PartTransfer {
            added: 1,
            conflicts: 1,
            ..PartTransfer::default()
        }
    );
    assert_eq!(titles(&older), ["作品 1", "作品 2", "作品 3"]);
    assert_eq!(
        older.current_snapshot(two.entity_id).unwrap(),
        two.snapshot_id
    );
    // 作者 a は同じ記録を使う。ぶつかった作品の作者 c は足さない。
    assert_eq!(count(&older, "SELECT count(*) FROM people"), 2);
    older.verify().unwrap();
    // 足した作品の本文・表紙は、写しが無くても読める。
    drop(part);
    fs::remove_dir_all(&destination).unwrap();
    older.verify().unwrap();
}

#[test]
fn copies_of_a_shelf_give_the_same_source_the_same_ids() {
    let temp = Temp::new();
    let shelf = Library::create(&temp.0.join("shelf")).unwrap();
    shelf.backup(&temp.0.join("copy")).unwrap();
    let copy = Library::open(&temp.0.join("copy")).unwrap();
    // 作者・シリーズ・共通のタグが両方で新しい。作品は、一つが同じで一つずつ別。
    let same = capture(&shelf, "1", "a", Some("s"));
    assert_eq!(
        capture(&copy, "1", "a", Some("s")).entity_id,
        same.entity_id
    );
    capture(&shelf, "2", "a", Some("s"));
    let three = capture(&copy, "3", "a", Some("s"));
    let ids = |library: &Library, sql: &str| -> Vec<Vec<u8>> {
        library
            .reader()
            .unwrap()
            .prepare(sql)
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap()
    };
    for sql in [
        "SELECT id FROM people",
        "SELECT id FROM series",
        "SELECT id FROM tags WHERE name='共通'",
        "SELECT id FROM source_media WHERE source_key='cover-1'",
    ] {
        assert_eq!(ids(&shelf, sql).len(), 1, "{sql}");
        assert_eq!(ids(&shelf, sql), ids(&copy, sql), "{sql}");
    }

    // だから、写しで保存した作品をぶつからずに足せる。
    let destination = temp.0.join("archive");
    copy.copy_works(&[same.entity_id, three.entity_id], &destination)
        .unwrap();
    let part = Library::open_part(&destination).unwrap();
    assert_eq!(
        shelf.merge_part(&part).unwrap(),
        PartTransfer {
            added: 1,
            already: 1,
            ..PartTransfer::default()
        }
    );
    assert_eq!(titles(&shelf), ["作品 1", "作品 2", "作品 3"]);
    shelf.verify().unwrap();

    // 別の棚の行とは重ならない。
    let other = Library::create(&temp.0.join("other")).unwrap();
    assert_ne!(
        capture(&other, "1", "a", Some("s")).entity_id,
        same.entity_id
    );
}

#[test]
fn a_part_from_another_shelf_is_refused_without_touching_this_one() {
    let temp = Temp::new();
    let shelf = Library::create(&temp.0.join("shelf")).unwrap();
    let one = capture(&shelf, "1", "a", None);
    let destination = temp.0.join("archive");
    shelf.copy_works(&[one.entity_id], &destination).unwrap();
    let other = Library::create(&temp.0.join("other")).unwrap();
    let part = Library::open_part(&destination).unwrap();
    assert!(matches!(
        other.merge_part(&part),
        Err(Error::Unsupported(_))
    ));
    assert!(other.works(10).unwrap().is_empty());
    other.verify().unwrap();
}

/// 棚と、同じところから分かれた写し。写しがサーバーの配る棚にあたる。
fn shelf_and_copy(temp: &Temp, fill: impl FnOnce(&Library)) -> (Library, Library, i64) {
    let shelf = Library::create(&temp.0.join("shelf")).unwrap();
    fill(&shelf);
    shelf.backup(&temp.0.join("copy")).unwrap();
    let copy = Library::open(&temp.0.join("copy")).unwrap();
    let after = copy.outbox_sequence().unwrap();
    (shelf, copy, after)
}

#[test]
fn works_and_revisions_saved_on_a_copy_come_back_once() {
    let temp = Temp::new();
    let mut one = None;
    let (shelf, copy, after) = shelf_and_copy(&temp, |shelf| {
        one = Some(capture(shelf, "1", "a", Some("s")));
        capture(shelf, "2", "a", None);
    });
    let one = one.unwrap();
    // 分かれたあとで、棚ではお気に入りを付け、写しでは改稿と新しい作品を保存した。
    shelf
        .set_user_state(
            LibraryId::now_v7(),
            one.entity_id,
            shelf.id,
            0,
            UserStateChange {
                favorite: Some(true),
                watching: None,
            },
        )
        .unwrap();
    let revised = capture_text(&copy, "1", "a", Some("s"), "直された本文");
    assert!(revised.created_revision);
    let three = capture(&copy, "3", "b", None);

    let outcome = shelf.adopt_captures(&copy, after).unwrap();
    assert_eq!(
        outcome,
        CaptureAdoption {
            added: 1,
            updated: 1,
            ..CaptureAdoption::default()
        }
    );
    assert_eq!(titles(&shelf), ["作品 1", "作品 2", "作品 3"]);
    assert_eq!(
        shelf.current_snapshot(one.entity_id).unwrap(),
        revised.snapshot_id
    );
    assert_eq!(
        shelf.current_snapshot(three.entity_id).unwrap(),
        three.snapshot_id
    );
    // 前の版は残り、棚で付けたお気に入りも変わらない。
    assert_eq!(
        count(
            &shelf,
            "SELECT count(*) FROM source_revisions r JOIN external_identities x ON x.entity_id=r.entity_id
              WHERE x.kind='work' AND x.external_key='1'"
        ),
        2
    );
    assert!(shelf.user_state(one.entity_id, shelf.id).unwrap().favorite);
    shelf.verify().unwrap();

    // 二度目は選ばない。棚を送り直した先でも、同じものをもう一度は取り込まない。
    let nothing = CaptureAdoption::default();
    assert_eq!(shelf.adopt_captures(&copy, after).unwrap(), nothing);
    shelf.backup(&temp.0.join("next")).unwrap();
    let next = Library::open(&temp.0.join("next")).unwrap();
    assert_eq!(next.adopt_captures(&copy, after).unwrap(), nothing);

    // 取り込んだ版の続きから、棚でも保存できる。写しが無くても読める。
    drop((copy, next));
    fs::remove_dir_all(temp.0.join("copy")).unwrap();
    assert!(capture_text(&shelf, "1", "a", Some("s"), "棚で保存した本文").created_revision);
    shelf.verify().unwrap();
}

#[test]
fn a_work_saved_on_both_sides_keeps_the_version_of_this_shelf() {
    let temp = Temp::new();
    let (shelf, copy, after) = shelf_and_copy(&temp, |shelf| {
        capture(shelf, "1", "a", None);
    });
    let here = capture_text(&shelf, "1", "a", None, "棚で保存した本文");
    capture_text(&copy, "1", "a", None, "写しで保存した本文");
    // 両方で新しい作品も、同じ識別子の別の版になる。
    let new_here = capture(&shelf, "2", "b", None);
    assert_eq!(capture(&copy, "2", "b", None).entity_id, new_here.entity_id);
    // ぶつからない作品は、作者が両方で新しくても取り込む。
    capture(&copy, "3", "b", None);
    assert_eq!(
        shelf.adopt_captures(&copy, after).unwrap(),
        CaptureAdoption {
            added: 1,
            conflicts: 2,
            ..CaptureAdoption::default()
        }
    );
    for saved in [here, new_here] {
        assert_eq!(
            shelf.current_snapshot(saved.entity_id).unwrap(),
            saved.snapshot_id
        );
    }
    shelf.verify().unwrap();
}

#[test]
fn a_work_removed_here_is_not_brought_back_by_a_copy() {
    let temp = Temp::new();
    let mut one = None;
    let (shelf, copy, after) = shelf_and_copy(&temp, |shelf| {
        one = Some(capture(shelf, "1", "a", None));
    });
    shelf
        .remove_work(LibraryId::now_v7(), one.unwrap().entity_id, 1)
        .unwrap();
    capture_text(&copy, "1", "a", None, "直された本文");
    assert_eq!(
        shelf.adopt_captures(&copy, after).unwrap(),
        CaptureAdoption {
            removed: 1,
            ..CaptureAdoption::default()
        }
    );
    assert!(titles(&shelf).is_empty());
    shelf.verify().unwrap();
}

#[test]
fn captures_travel_in_pages_of_small_parts() {
    let temp = Temp::new();
    let mut one = None;
    let (shelf, copy, after) = shelf_and_copy(&temp, |shelf| {
        one = Some(capture(shelf, "1", "a", Some("s")));
        capture(shelf, "2", "a", None);
    });
    let one = one.unwrap();
    assert_eq!(copy.captures_until(after, 10).unwrap(), None);
    let revised = capture_text(&copy, "1", "a", Some("s"), "直された本文");
    capture(&copy, "3", "b", None);
    capture(&copy, "4", "b", None);

    let (mut at, mut page, mut total) = (after, 0, (0, 0));
    while let Some(until) = copy.captures_until(at, 2).unwrap() {
        let destination = temp.0.join(format!("part-{page}"));
        copy.copy_captures(at, until, &destination).unwrap();
        let part = Library::open_part(&destination).unwrap();
        // 渡すのは保存したものだけ。
        assert!(titles(&part).iter().all(|title| title != "作品 2"));
        let outcome = shelf.adopt_received(&part).unwrap();
        assert_eq!((outcome.conflicts, outcome.removed), (0, 0));
        total = (total.0 + outcome.added, total.1 + outcome.updated);
        let again = shelf.adopt_received(&part).unwrap();
        assert_eq!(again, CaptureAdoption::default());
        at = until;
        page += 1;
    }
    assert_eq!((page, total), (2, (2, 1)));
    assert_eq!(titles(&shelf).len(), 4);
    assert_eq!(
        shelf.current_snapshot(one.entity_id).unwrap(),
        revised.snapshot_id
    );
    shelf.verify().unwrap();
}

#[test]
fn only_what_the_copy_saved_after_the_given_point_is_adopted() {
    let temp = Temp::new();
    let (shelf, copy, _) = shelf_and_copy(&temp, |_| {});
    capture(&copy, "1", "a", None);
    let after = copy.outbox_sequence().unwrap();
    capture(&copy, "2", "a", None);
    assert_eq!(shelf.adopt_captures(&copy, after).unwrap().added, 1);
    assert_eq!(titles(&shelf), ["作品 2"]);

    let other = Library::create(&temp.0.join("other")).unwrap();
    assert!(matches!(
        other.adopt_captures(&copy, 0),
        Err(Error::Unsupported(_))
    ));
}

/// `PIEP_CAPTURE_SHELF` には、棚の台帳と、初めの 500 件と終わりの 600 番ぶんの保存が指す実体を置いた
/// 写しを指定する。写した先と実体を共有するので、本物の棚は指定しない。
#[test]
#[ignore = "実際の棚の保存の記録で受け渡しを確かめる（PIEP_CAPTURE_SHELF を指定）"]
fn probe_passing_real_captures() {
    let root = PathBuf::from(std::env::var_os("PIEP_CAPTURE_SHELF").expect("PIEP_CAPTURE_SHELF"));
    let id = Library::backup_identity(&root).unwrap();
    let source = Library::open_matching(&root, id).unwrap();
    let temp = Temp::new();
    let shelf = Library::create_staged_copy(&temp.0.join("shelf"), id).unwrap();
    let last = source.outbox_sequence().unwrap();
    let mut total = CaptureAdoption::default();
    for from in [0, last - 600] {
        let mut at = from;
        for page in 0..5 {
            let Some(until) = source.captures_until(at, 100).unwrap() else {
                break;
            };
            let destination = temp.0.join(format!("part-{from}-{page}"));
            let started = std::time::Instant::now();
            source.copy_captures(at, until, &destination).unwrap();
            let copied = started.elapsed();
            let part = Library::open_part(&destination).unwrap();
            let started = std::time::Instant::now();
            let outcome = shelf.adopt_received(&part).unwrap();
            println!(
                "{at}..{until}: 写し {copied:?} 取り込み {:?} {outcome:?}",
                started.elapsed()
            );
            assert_eq!((outcome.conflicts, outcome.removed), (0, 0));
            total.added += outcome.added;
            total.already += outcome.already;
            at = until;
        }
    }
    let saved = shelf
        .reader()
        .unwrap()
        .prepare("SELECT entity_id FROM entity_current")
        .unwrap()
        .query_map([], |r| r.get::<_, Vec<u8>>(0))
        .unwrap()
        .map(|id| LibraryId::from_slice(&id.unwrap()).unwrap())
        .collect::<Vec<_>>();
    for entity in &saved {
        assert_eq!(
            shelf.current_snapshot(*entity).unwrap(),
            source.current_snapshot(*entity).unwrap()
        );
    }
    let files = shelf.verify().unwrap();
    println!("{total:?} 対象 {} 検査したファイル {files}", saved.len());
}
