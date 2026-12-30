-- 添付の PDF の、文字が画像や図形になっているページから読み取った行。ファイルから作り直せる派生の表。
-- 実体の参照に数えないよう、外部キーは張らない（回収のときに、無くなったファイルの行を消す）。
CREATE TABLE attachment_recognitions (
    file_id BLOB PRIMARY KEY CHECK(length(file_id) = 32),
    recipe INTEGER NOT NULL CHECK(recipe > 0),
    pages_json TEXT NOT NULL CHECK(json_valid(pages_json))
) STRICT;

-- 読み取りの使えない環境で数えた版。使える環境で開いたときに数え直す。
ALTER TABLE attachment_text_stats ADD COLUMN waiting INTEGER NOT NULL DEFAULT 0 CHECK(waiting IN (0,1));
