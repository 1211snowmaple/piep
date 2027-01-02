//! 携帯端末とサーバーの間を流れるデータの型。読む側の型と、お気に入り・読書位置の
//! 書き込みの型（`MobileFavoriteUpdate`・`MobileReadingUpdate`）がある。
//!
//! サーバー（`src-tauri/src/server`）がこの形で送り、携帯の Rust（`android/src-tauri`）が
//! 同じ型で受けて、そのまま画面へ渡す。画面側の TypeScript の型
//! （`shared/mobileApi.ts`）は、このファイルから `tools/api-types` が生成する。
//! 型を足すとき・項目を変えるときは、ここを直して生成し直す。
//!
//! ここには型と、両側で同じにしたい検査（一覧の条件の `validate`）だけを置く。
//! 棚の問い合わせへの変換はサーバー側（`server::reader`）にある。

use serde::{Deserialize, Serialize};

mod errors;
mod search;
pub use errors::{MutationConflict, ReaderError, ReaderErrorCode};
pub use search::*;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileEntity {
    pub source: String,
    pub source_key: String,
    pub display_name: String,
    pub count: i64,
    pub description: Option<String>,
    pub sample_title: Option<String>,
    pub has_cover: bool,
    pub is_concluded: Option<bool>,
    /// 新作を見張っているか。
    #[serde(default)]
    pub watching: bool,
    /// シリーズの最初の回の作者。作者の行では無い。
    pub author_name: Option<String>,
    /// 棚にある作品の文字数の合計。
    pub text_length: i64,
    /// 棚に最後に保存した時刻（ミリ秒）。
    pub latest_saved_at: i64,
    /// 取得元にあって棚に無い話の数。シリーズだけ。分からない時は 0。
    pub unsaved_count: i64,
}

/// 作者・シリーズの一覧を絞る条件。一度に一つ。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MobileEntityFilter {
    Watching,
    Pixiv,
    Fanbox,
    /// 連載中のシリーズ。
    Ongoing,
    /// 完結したシリーズ。
    Concluded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileEntityPage {
    pub items: Vec<MobileEntity>,
    pub next_offset: Option<i64>,
    pub total: i64,
}

/// 作者の中のシリーズ一覧。続きは不透明なカーソルで辿る。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileEntitySeriesPage {
    pub items: Vec<MobileEntity>,
    pub next_cursor: Option<String>,
    pub total: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileFacet {
    pub name: String,
    pub count: i64,
}

/// 作者・シリーズの画面を一度で描くための情報。保存先のパスは含めない。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileEntityDetail {
    pub source: String,
    pub source_key: String,
    pub display_name: String,
    pub description: Option<String>,
    pub work_count: i64,
    pub has_cover: bool,
    pub has_banner: bool,
    pub is_concluded: Option<bool>,
    pub published_count: Option<i64>,
    pub links: Vec<String>,
    pub tags: Vec<MobileFacet>,
    pub series_count: Option<i64>,
    /// 新作を見張っているか。
    #[serde(default)]
    pub watching: bool,
    pub collections: Vec<MobileCollection>,
    /// どこまで読んだか。シリーズだけ。
    pub reading: Option<MobileGroupReading>,
}

/// 読む順のある並びを、どこまで読んだか。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGroupReading {
    /// 棚にある作品の数と、そのうち読み終えた数。
    pub total: i64,
    pub finished: i64,
    /// 続きを読む作品。全部読み終えていれば無い。
    pub next: Option<MobileGroupNext>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGroupNext {
    pub work: MobileWork,
    /// 並びの中の順番。1 から。
    pub position: i64,
    /// 読書中なら、最後に読んだ時刻（ミリ秒）。まだ開いていなければ無い。
    pub read_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCollection {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub collection_kind: String,
    pub member_count: i64,
    pub available_count: i64,
    /// 棚に保存してある回の文字数の合計。
    pub text_length: i64,
    /// コレクションを最後に変えた時刻（ミリ秒）。
    pub updated_at: i64,
    pub cover_mode: String,
    pub cover_revision: i64,
    pub has_single_cover: bool,
    pub has_file_cover: bool,
    pub cover_tiles: Vec<MobileCollectionCoverTile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCollectionCoverTile {
    pub source: String,
    pub source_id: String,
    pub title: String,
    pub author_name: String,
    pub has_cover: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobilePerson {
    pub source: String,
    pub key: String,
    pub role: String,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSeriesMembership {
    pub source: String,
    pub key: String,
    pub title: String,
    pub content_order: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobilePage {
    pub page: usize,
    pub page_count: usize,
    pub html: String,
    pub total_plain_text_chars: usize,
    pub source_page_starts: Vec<usize>,
}

/// 棚の作品の一件（棚の UUID で指す）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileWork {
    /// 作品の UUID。
    pub id: String,
    /// 今の保存版の UUID。版が変わると変わるので、表紙を取り直す目印になる。
    pub snapshot_id: String,
    pub source: String,
    pub source_id: String,
    pub title: String,
    pub author_name: String,
    /// 取得元の作者の ID。分からなければ空。
    pub author_id: String,
    pub content_type: String,
    pub tags: Vec<String>,
    pub excerpt: Option<String>,
    pub text_length: i64,
    pub asset_count: i64,
    pub has_cover: bool,
    pub current_version: i64,
    /// 反映中の編集があるか。
    pub edited: bool,
    /// 反映中の編集の UUID。編集し直すと変わるので、読書位置と保存の印を分ける目印になる。
    pub edit_id: Option<String>,
    pub favorite: bool,
    /// この利用者のお気に入りの更新世代（十進の文字列）。付け外しの `expected` に渡す。
    pub favorite_generation: String,
    /// 作品の改稿を見張っているか。
    #[serde(default)]
    pub watching: bool,
    pub series_title: Option<String>,
    pub series_id: Option<String>,
    /// 公開日（ISO 8601）。
    pub source_created_at: Option<String>,
    /// 保存日（ISO 8601）。
    pub saved_at: String,
}

/// 棚の作品のお気に入りを付け外しする。`request_id` は端末が作る UUID で、送り直しても
/// 一度だけ効く。`expected` は手元の更新世代（十進の文字列）。違えば 409 で今の値が返る。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileFavoriteUpdate {
    pub request_id: String,
    pub expected: String,
    pub favorite: bool,
}

/// 作品の更新の監視を付け外しする。`request_id` は端末が作る UUID で、送り直しても一度だけ効く。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileWatchOrder {
    pub request_id: String,
    pub watching: bool,
}

/// 作者・シリーズの新作の監視を付け外しする。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileTargetWatchOrder {
    pub request_id: String,
    /// `author`（作者）・`series`（シリーズ）。
    pub kind: String,
    pub source: String,
    pub source_key: String,
    pub watching: bool,
}

/// 監視の今の値。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileWatch {
    pub watching: bool,
}

/// 新しいコレクションを作る。`works` は棚の作品の UUID で、渡した順に入る。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileCollectionOrder {
    pub request_id: String,
    pub title: String,
    pub works: Vec<String>,
}

/// コレクションに作品を足す・外す。もう入っている作品と、入っていない作品は飛ばす。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileCollectionWorks {
    pub request_id: String,
    pub add: Vec<String>,
    pub remove: Vec<String>,
}

/// 作った（変えた）コレクションの UUID。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCreatedCollection {
    pub id: String,
}

/// コレクションの名前の長さ。
pub const MAX_COLLECTION_TITLE: usize = 200;

/// お気に入りの今の値と更新世代（十進の文字列）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileFavorite {
    pub favorite: bool,
    pub generation: String,
}

/// 棚の読書位置の場所。`viewKind` は `snapshot`（版の写し）か `edit`（編集）で、
/// `viewId` はその UUID。`page` は携帯に渡す本文と同じ区切りで数えた 0 からの番号、
/// `ratioPpm` はそのページ内のスクロールの割合（百万分率）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileReadingLocation {
    pub view_kind: String,
    pub view_id: String,
    pub page: u64,
    pub ratio_ppm: u32,
    /// 画面の上端にあった行。あれば割合より先に使う（画面の大きさが違っても同じ行になる）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<MobileReadingLine>,
}

/// ページの中の行。本文の目印（改行や段落や絵）を数えた `mark` 番目の後ろ（0 は最初の目印より前）で、
/// 次の目印までを `partPpm`（百万分率）だけ進んだ所（前半は目印そのもの、後半はその後の文）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileReadingLine {
    pub mark: u64,
    pub part_ppm: u32,
}

/// 棚の作品の読書位置（認証した利用者のもの）。`location` が空なのは、消した位置か、
/// ページで表せない位置。`mine` はこの端末が書いた位置か。`updatedAt` は棚が受けた時刻
/// （ミリ秒）。`generation` は更新世代（十進の文字列。まだ位置が無ければ "0"）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileReading {
    pub work: String,
    pub location: Option<MobileReadingLocation>,
    pub finished: bool,
    pub mine: bool,
    pub updated_at: Option<i64>,
    pub generation: String,
}

/// 読書位置の一覧の一ページ。初めは `cursor` を空で頼み、返った `cursor` を次へ渡す。
/// `more` なら続きがある。続きが無くなったあとも、同じ `cursor` で変わった分だけを受け取れる。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileReadingPage {
    pub items: Vec<MobileReading>,
    pub cursor: String,
    pub more: bool,
}

/// 棚の作品の読書位置を書く。`request_id` は端末が作る UUID で、送り直しても一度だけ
/// 効く。`expected` は手元の更新世代（十進の文字列）。違えば 409 で今の位置が返る。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileReadingUpdate {
    pub request_id: String,
    pub expected: String,
    pub location: MobileReadingLocation,
    pub finished: bool,
}

/// 棚の一覧の一ページ。続きは `next_cursor` を変えずに次の要求へ渡す。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileWorkPage {
    pub items: Vec<MobileWork>,
    pub next_cursor: Option<String>,
    pub total_estimate: Option<i64>,
    pub index_complete: bool,
}

/// 棚の作品の保存した版の一つ。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileVersion {
    /// その版の写しの ID。以前の版を読むときはこの写しの本を引く。
    pub snapshot_id: String,
    pub version: i64,
    pub text_length: Option<i64>,
    /// 保存日（ISO 8601）。
    pub saved_at: String,
}

/// 棚の作品の画面。`work.excerpt` は取得元の説明。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileWorkDetail {
    pub work: MobileWork,
    pub people: Vec<MobilePerson>,
    pub series: Vec<MobileSeriesMembership>,
    /// 古い順。
    pub versions: Vec<MobileVersion>,
    /// 反映中の編集の基準の版。編集がなければ空。
    pub edit_base_version: Option<i64>,
    /// 今の版の画像のうち、保存できていない数。
    pub missing_images: i64,
    /// 要確認の理由：`incomplete`・`unavailable`・`restricted`・`error`・`other`。要確認でなければ空。
    pub hold: Option<String>,
    /// デスクトップ版で作った覚え書き。
    pub notes: Vec<MobileWorkNote>,
}

/// AI が作った覚え書き。携帯では読むだけ。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileWorkNote {
    /// `synopsis`（この作品のあらすじ）か `recap`（前の話のあらすじ）。
    pub kind: String,
    pub text: String,
    /// 作った時刻（ISO 8601）。
    pub created_at: String,
}

/// 保存した一つの版の中身。版どうしを比べる画面が読む。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRevision {
    /// 保存していなければ空。空の本文を保存した版は空の文字列。
    pub text: Option<String>,
    pub metadata: MobileRevisionMetadata,
}

/// 版に記録した作品情報。空は、その版に記録が無いこと。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRevisionMetadata {
    pub title: Option<String>,
    pub caption: Option<String>,
    pub author: Option<String>,
    pub series: Option<String>,
    pub body_structure: Option<String>,
    pub tags: Option<Vec<String>>,
    pub published_at: Option<String>,
    pub updated_at: Option<String>,
    /// 画像・添付の記録がそろっていないと false。
    pub assets_known: bool,
    pub assets: Vec<MobileRevisionAsset>,
}

/// 版の画像・添付の一つ。取得元の URL は渡さず、同じかどうかだけを比べられる印にする。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRevisionAsset {
    pub key: String,
    pub kind: String,
    pub label: String,
    pub source: String,
    pub available: Option<bool>,
    pub content_hash: Option<String>,
}

/// 棚の検索欄の候補の一件。作者・シリーズは
/// `source`・`source_key` が取得元と ID、題は `value` が取得元の ID で `source_key` が棚の
/// 作品の ID、タグは `value` がタグ。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSearchSuggestion {
    pub kind: String,
    pub label: String,
    pub value: String,
    pub count: Option<i64>,
    pub exact_match: bool,
    pub source: Option<String>,
    pub source_key: Option<String>,
}

/// 棚の検索欄の候補の一覧。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSearchSuggestions {
    pub items: Vec<MobileSearchSuggestion>,
}

/// 棚のコレクションの一回。棚に無い（未保存の）回は `work` が空で、入れた時の題と作者。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCollectionMember {
    pub title: String,
    pub author_name: String,
    pub position: i64,
    pub work: Option<MobileWork>,
}

/// 読む順のある並び（シリーズか、読む順ありのコレクション）の中での位置と、前後の作品。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileReadingOrder {
    pub title: String,
    /// 1 から。棚にある作品だけで数える。
    pub position: i64,
    pub total: i64,
    pub previous: Option<MobileWork>,
    pub next: Option<MobileWork>,
}

/// 次に読む作品の候補の、一つのまとまり。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileNextReads {
    /// `collection`（読む順のないコレクション）・`author`（同じ作者）・`similar`（似たタグの、ほかの作者）。
    pub kind: String,
    /// コレクションの棚の ID。ほかのまとまりにはない。
    pub collection: Option<String>,
    /// コレクションか作者の名前。似たタグのまとまりは空。
    pub title: String,
    pub works: Vec<MobileNextRead>,
}

/// 次に読む作品の候補の一件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileNextRead {
    pub work: MobileWork,
    /// いま読んだ作品と共通する、棚で珍しいタグ。
    pub shared_tags: Vec<String>,
}

/// 棚のコレクションの一覧の一ページ。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCollectionPage {
    pub items: Vec<MobileCollection>,
    pub next_cursor: Option<String>,
}

/// 棚のコレクションの画面。`id` は棚の UUID、表紙は `cover_mode` の枠ごとに
/// `/collections/{id}/cover/{single|file|tile-N}` から引く。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCollectionDetail {
    #[serde(flatten)]
    pub summary: MobileCollection,
    pub members: Vec<MobileCollectionMember>,
    pub next_cursor: Option<String>,
    /// どこまで読んだか。順序付きのコレクションの、初めのページだけ。
    pub reading: Option<MobileGroupReading>,
}

/// 作品の保存をサーバーに頼む。`request_id` は送り直しでも変えない。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSaveOrder {
    pub request_id: String,
    pub url: String,
    /// 一覧で見えていた題。保存できるまで、依頼の一覧に出す。
    pub title: Option<String>,
}

/// 一つの取得元の作品 ID の並び。棚にあるかを照らす要求と、あったものだけを返す応答の両方に使う。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileWorkKeys {
    pub source: String,
    pub ids: Vec<String>,
}

/// 携帯が一度に頼める・照らせる作品の数。一つの一覧から読み取る上限と同じ。
pub const MAX_WORK_KEYS: usize = 300;

/// 受け付けた保存の依頼。時刻は UNIX 時刻のミリ秒。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSaveRequest {
    pub request_id: String,
    pub source: String,
    pub source_id: String,
    /// `accepted`（受付済み）・`saving`（保存中）・`saved`（保存済み）・`attention`（要対応）。
    pub status: String,
    /// `saved` では `incomplete`（一部の画像などが欠けた）だけ。`attention` では `auth_required`・`restricted`・`missing`・`source_busy`・`failed`。
    pub reason: Option<String>,
    /// 保存した作品の題。保存できるまでは、頼んだときの題。
    pub title: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// この端末の保存の依頼。新しい順。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSaveRequests {
    /// この端末から頼めるか。
    pub allowed: bool,
    pub items: Vec<MobileSaveRequest>,
}

/// この端末の依頼を取り下げる。待っている依頼は始めず、済んだ依頼は一覧から消す。保存している最中の依頼は残る。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileSaveWithdrawal {
    pub request_ids: Vec<String>,
}

/// EPUB の書き出しで選べるテンプレート。`auto` は取得元に合わせる。
pub const EPUB_TEMPLATES: [&str; 4] = ["auto", "default", "pixiv", "fanbox"];

/// EPUB の書き出しをサーバーに頼む。`request_id` は端末で作り、送り直しても同じ物を使う。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileEpubOrder {
    pub request_id: String,
    /// `work`（作品）・`collection`（コレクションを一冊に）。
    pub kind: String,
    pub target_id: String,
    /// `EPUB_TEMPLATES` のどれか。
    pub template: String,
    /// `vertical`・`horizontal`。空はテンプレートに従う。
    pub writing_mode: Option<String>,
    pub shrink_images: bool,
}

/// サーバーに頼んだ EPUB。時刻は UNIX 時刻のミリ秒。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileEpub {
    pub request_id: String,
    pub kind: String,
    pub target_id: String,
    pub title: String,
    pub template: String,
    pub writing_mode: Option<String>,
    pub shrink_images: bool,
    /// `waiting`（待機中）・`building`（作成中）・`ready`（受け取れる）・`failed`（失敗）・`expired`（期限切れ）。
    pub status: String,
    /// 読み込んだ作品の数と、全部の数。
    pub done: u32,
    pub total: u32,
    /// 本文が無く、入れられなかった作品の数。
    pub missing: u32,
    /// 入れられなかった画像の数。
    pub skipped_images: u32,
    /// 受け取るときの名前。
    pub file_name: Option<String>,
    pub size: i64,
    pub created_at: i64,
    /// 受け取れる期限。
    pub ready_until: Option<i64>,
}

/// 新作と改稿の確認をサーバーに始めさせる。見つけた分はサーバーが保存する。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileUpdateOrder {
    /// 保存した作品の改稿は見ずに、監視している作者とシリーズの新作だけを確かめる。
    pub new_works_only: bool,
    /// 確かめる相手を一つに絞る。監視していなくてもよい。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<MobileUpdateTarget>,
}

/// 棚にある作者かシリーズ。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileUpdateTarget {
    /// `author` か `series`。
    pub kind: String,
    pub source: String,
    pub source_key: String,
}

/// 取得元ひとつの自動保存の間隔と上限。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileUpdatePlan {
    pub source: String,
    /// 新作を確かめる間隔（時間）。0 なら確かめない。
    pub new_works_hours: u32,
    /// 改稿の確認が監視対象を一周する日数。0 なら確かめない。
    pub revision_days: u32,
    /// 一日に保存する作品の上限。
    pub daily_saves: u32,
}

/// 自動保存の設定を変える。無い取得元はそのまま残す。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MobileUpdateSettings {
    pub enabled: bool,
    pub plans: Vec<MobileUpdatePlan>,
}

/// 取得元ひとつの自動保存の設定と、今日の数・次に始めるころ（UNIX 時刻のミリ秒）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileUpdateSchedule {
    pub plan: MobileUpdatePlan,
    pub saved_today: i64,
    pub next_new_works: Option<i64>,
    pub next_revisions: Option<i64>,
}

/// サーバーの新作・改稿の確認の様子。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileUpdateCheck {
    /// この端末から始められるか。作品の保存と同じ許可。
    pub allowed: bool,
    /// サーバーが接続を預かっている取得元。無ければ確かめられない。
    pub sources: Vec<String>,
    /// 頼んだ確認か定期の確認が、待っているか動いている。
    pub checking: bool,
    /// 予定の確認を次に始めるころ（UNIX 時刻のミリ秒）。予定が無ければ無い。
    pub next: Option<i64>,
    /// 自動保存を入れているか。
    pub enabled: bool,
    /// 接続を預かっている取得元ごとの設定。
    pub schedules: Vec<MobileUpdateSchedule>,
    /// いちばん新しく始めた確認。
    pub last: Option<MobileUpdateRun>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileUpdateRun {
    /// UNIX 時刻のミリ秒。
    pub started_at: i64,
    /// 始めた順に並ぶ。定期の確認では、同じ取得元の新作と改稿が別々に入る。
    pub runs: Vec<MobileUpdateSource>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileUpdateSource {
    pub source: String,
    /// 新作だけを確かめたか。`false` なら改稿も確かめた。
    pub new_works_only: bool,
    /// 相手を一つに絞って頼まれた確認の、その名前。
    pub target: Option<String>,
    /// 仕事の状態。確かめる相手が無かったときと、棚が入れ替わって記録が無いときは無い。
    pub status: Option<String>,
    pub processed: i64,
    pub totals: i64,
    pub saved: i64,
    pub errors: i64,
    pub held: i64,
}

/// 端末あての知らせ。文はサーバーが書き、携帯は種類ごとに出し方だけを決める。
/// 知らない種類と画面も受け取れるので、サーバーに種類を足しても携帯を先に直さなくてよい。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileNotice {
    /// サーバーの中で増えていく番号。
    pub id: i64,
    /// `saves`（頼んだ保存）・`works`（新しい作品）・`checks`（確認の問題）。
    pub topic: String,
    pub title: String,
    pub text: String,
    /// 押したときに開く画面。`work`（`source` と `sourceId` の作品）・`library`・`saves`・`updates`。
    pub page: String,
    pub source: Option<String>,
    pub source_id: Option<String>,
    /// 出来事の時刻（UNIX 時刻のミリ秒）。頼んだ保存は依頼の `updatedAt`、確認は `startedAt` と同じ。
    pub at: i64,
}

/// 前に受け取った所より後の知らせ。古い順。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileNotices {
    pub items: Vec<MobileNotice>,
    /// 次に渡す位置。
    pub cursor: i64,
    /// この端末の頼んだ保存が、まだ終わっていない。早めに聞き直すとよい。
    pub waiting: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_collection_detail_is_one_flat_object_on_the_wire() {
        let json = r#"{"id":"c1","name":"棚","description":null,"collectionKind":"manual","memberCount":1,"availableCount":0,"textLength":0,"updatedAt":0,"coverMode":"tiles","coverRevision":0,"hasSingleCover":false,"hasFileCover":false,"coverTiles":[],"members":[{"title":"題","authorName":"作者","position":0,"work":null}],"nextCursor":null}"#;
        let detail: MobileCollectionDetail = serde_json::from_str(json).unwrap();
        assert_eq!(detail.summary.cover_mode, "tiles");
        assert_eq!(detail.members.len(), 1);
        let written = serde_json::to_value(&detail).unwrap();
        assert_eq!(written["name"], "棚");
        assert_eq!(written.get("nextCursor"), Some(&serde_json::Value::Null));
        assert!(written.get("position").is_none());
        assert!(written.get("summary").is_none());
    }
}
