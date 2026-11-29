/**
 * お気に入り・読みかけの確認で棚が選ぶ作品の上限。
 * Rust の `SHELF_SCOPE_LIMIT`（`update_jobs_items.rs`）と同じ値で、Rust の試験が食い違いを見つける。
 * 画面は最初の描画からこの値で書く（あとから件数を取りに行くと文言の幅が動く）。
 */
export const SHELF_SCOPE_LIMIT = 500;
