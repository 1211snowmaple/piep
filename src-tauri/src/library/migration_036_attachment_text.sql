-- 添付の PDF・テキストから取り出した本文の文字数。取り出しの版が上がったら数え直す派生の表。
CREATE TABLE attachment_text_stats (
    snapshot_id BLOB PRIMARY KEY REFERENCES revision_snapshots(id),
    recipe INTEGER NOT NULL CHECK(recipe > 0),
    text_length INTEGER NOT NULL CHECK(text_length >= 0)
) STRICT, WITHOUT ROWID;

-- 一覧の `text_length` のうち、添付から足した分。
ALTER TABLE work_current_projection ADD COLUMN attached_length INTEGER NOT NULL DEFAULT 0 CHECK(attached_length >= 0);
