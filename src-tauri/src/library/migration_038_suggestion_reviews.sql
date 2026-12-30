-- 確認の途中の候補。保留と、直しかけの名前・順・選択を、アプリを閉じても残す。
-- この行のある候補は、走査のし直しと、まとめて片付ける操作では消さない。
CREATE TABLE collection_suggestion_reviews (
    suggestion_id BLOB PRIMARY KEY REFERENCES collection_suggestions(id),
    held INTEGER NOT NULL CHECK(held IN (0,1)),
    draft_json TEXT CHECK(draft_json IS NULL OR json_valid(draft_json)),
    updated_at INTEGER NOT NULL,
    CHECK(held=1 OR draft_json IS NOT NULL)
) STRICT;
