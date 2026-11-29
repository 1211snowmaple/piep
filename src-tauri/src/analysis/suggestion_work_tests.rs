use super::*;

#[test]
fn suggestion_author_keys_match_the_existing_rules() {
    for (source, author_id, name, name_key, author_key) in [
        (
            "pixiv",
            "42",
            "　ＡＬＩＣＥ・カナ　",
            "alice・かな",
            "alice・かな",
        ),
        ("fanbox", "alice", "Alice かな", "alice かな", "alice かな"),
        ("pixiv", "42", "", "", "pixiv:42"),
        ("fanbox", "alice", "　\t", "", "fanbox:alice"),
        ("pixiv", "", " ", "", "pixiv:"),
        ("pixiv", "42", "!!!", "", ""),
    ] {
        let work = SuggestionWork {
            id: 1,
            source: source.into(),
            source_id: "1".into(),
            title: "作品".into(),
            author_name: name.into(),
            author_id: author_id.into(),
            cover_path: None,
            text_length: 0,
            published_at: String::new(),
            content_type: "novel".into(),
        };
        assert_eq!(work.author_name_key(), name_key, "{name:?}");
        assert_eq!(work.author_key(), author_key, "{name:?}");
    }
}

#[test]
fn suggestion_work_rows_preserve_values_and_selection() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE works (
             id INTEGER PRIMARY KEY, source TEXT, source_id TEXT, title TEXT,
             author_name TEXT, author_id TEXT, cover_path TEXT, text_length INTEGER,
             source_created_at TEXT, saved_at TEXT, content_type TEXT
         );
         INSERT INTO works VALUES
             (9, 'fanbox', '19', 'お知らせ', '別の作者', NULL, NULL, 28,
              NULL, '2026-02-01', 'article'),
             (2, 'pixiv', '12', '物語', '作者', '42', 'cover', 534,
              '2026-01-01', '2026-01-02', 'novel');",
    )
    .unwrap();

    let rows = load_suggestion_works(&conn, None).unwrap();
    assert_eq!(rows.iter().map(|row| row.id).collect::<Vec<_>>(), [2, 9]);
    let [story, notice] = rows.as_slice() else {
        unreachable!();
    };
    assert_eq!(story.source, "pixiv");
    assert_eq!(story.source_id, "12");
    assert_eq!(story.title, "物語");
    assert_eq!(story.author_name, "作者");
    assert_eq!(story.author_id, "42");
    assert_eq!(story.cover_path.as_deref(), Some("cover"));
    assert_eq!(story.text_length, 534);
    assert_eq!(story.published_at, "2026-01-01");
    assert_eq!(story.content_type, "novel");
    assert_eq!(notice.author_id, "");
    assert_eq!(notice.cover_path, None);
    assert_eq!(notice.published_at, "2026-02-01");
    assert_eq!(notice.content_type, "article");

    let selected = load_suggestion_works(&conn, Some(&[9, 9, 42])).unwrap();
    assert_eq!(selected.iter().map(|row| row.id).collect::<Vec<_>>(), [9]);
    assert!(load_suggestion_works(&conn, Some(&[])).unwrap().is_empty());
}
