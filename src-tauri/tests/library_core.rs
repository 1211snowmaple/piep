// 保管・スキーマの試験を WebView、検索モデル、デスクトップのプロセスから独立して実行する。
// 同じソースを使い、アプリ固有の状態を持ち込まずに障害時の条件まで検査する。
#[path = "../src/library/mod.rs"]
pub mod library;
#[path = "../src/source_assets.rs"]
mod source_assets;
