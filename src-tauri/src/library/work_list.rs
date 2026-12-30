//! 棚の一覧。保存状態・有効な編集・利用者の状態から作り直せる派生の表を、並べ替えの鍵ごとの
//! 索引で引く。続きのページは位置（鍵と作品）で引くので、何ページ目でも同じ速さで返る。

use super::{Error, Fingerprint, Library, LibraryId, Result};
use piep_mobile_api::MobileWorkSort;
use rusqlite::{params, Connection, OptionalExtension, ToSql};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

/// 一覧の行の作り方の版。変えたら、書き込みで開いたときに全行を作り直す。
pub(super) const RECIPE: i64 = 6;
const PAGE_LIMIT: usize = 500;
/// ページ番号で読み飛ばせる件数。
const OFFSET_LIMIT: usize = 100_000;

/// 一作品の一覧の行。?1 作品、?2 一覧の持ち主、?3 有効な編集、?4 編集の題、?5 作り方の版。
/// 題は編集の題（前後の空白を除いて空でなければ）か、保存版の題。空白は改行や
/// 全角の空白を含む Unicode の空白。
/// 容量は保存した原本・画像・添付で、同じ中身は一度だけ数える。原本から取り出した本文は数えない。
/// 改稿（revised）は作者の改稿を保存したか。移行で入った「修復」の版から分けた版だけなら数えない。
/// 画像の数は画像と image/ の添付、添付の数はそれ以外の添付。
/// 文字数は投稿の本文に、添付から取り出した本文を足したもの。足した分は別の列にも持つ。
const ROW_SQL: &str = "SELECT c.entity_id,c.snapshot_id,?3,
 coalesce((SELECT provider FROM external_identities INDEXED BY external_identity_entity WHERE entity_id=c.entity_id AND kind='work' ORDER BY provider,external_key LIMIT 1),''),
 coalesce((SELECT external_key FROM external_identities INDEXED BY external_identity_entity WHERE entity_id=c.entity_id AND kind='work' ORDER BY provider,external_key LIMIT 1),''),
 w.content_type,
 coalesce(nullif(trim(?4,char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)),''),trim(CAST(coalesce(json_extract(s.metadata_json,'$.title'),'') AS TEXT),char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288))),
 CAST(coalesce(json_extract(s.metadata_json,'$.author_name'),'') AS TEXT),
 r.discovered_at,
 CASE json_type(s.metadata_json,'$.create_date') WHEN 'integer' THEN json_extract(s.metadata_json,'$.create_date') END,
 (SELECT max(v) FROM (SELECT st.source_updated_at AS v FROM source_entity_state st WHERE st.entity_id=c.entity_id
   UNION ALL SELECT CASE json_type(s.metadata_json,'$.update_date') WHEN 'integer' THEN json_extract(s.metadata_json,'$.update_date') END)),
 coalesce((SELECT t.text_length FROM body_text_stats t WHERE t.file_id=s.body_file_id),
   CASE json_type(s.metadata_json,'$.text_length') WHEN 'integer' THEN max(json_extract(s.metadata_json,'$.text_length'),0) END,0)
   +coalesce(a.text_length,0),
 (SELECT coalesce(sum(f.original_size),0) FROM content_files f JOIN (
   SELECT file_id FROM snapshot_files WHERE snapshot_id=c.snapshot_id
   UNION SELECT mr.file_id FROM snapshot_media m JOIN media_renditions mr ON mr.id=m.rendition_id WHERE m.snapshot_id=c.snapshot_id
   UNION SELECT o.raw_file_id FROM snapshot_observations so JOIN acquisition_observations o ON o.id=so.observation_id WHERE so.snapshot_id=c.snapshot_id AND o.result_snapshot_id=c.snapshot_id
   ) selected ON selected.file_id=f.id),
 (SELECT count(*) FROM snapshot_media WHERE snapshot_id=c.snapshot_id)
   +(SELECT count(*) FROM snapshot_files WHERE snapshot_id=c.snapshot_id AND role<>'raw'),
 r.ordinal,
 coalesce((SELECT favorite FROM work_user_state WHERE work_id=c.entity_id AND user_id=?2),0),
 coalesce((SELECT watching FROM work_user_state WHERE work_id=c.entity_id AND user_id=?2),0),
 EXISTS(SELECT 1 FROM snapshot_media WHERE snapshot_id=c.snapshot_id AND role='cover' AND rendition_id IS NOT NULL),
 EXISTS(SELECT 1 FROM snapshot_series WHERE snapshot_id=c.snapshot_id),
 r.ordinal>1 AND EXISTS(SELECT 1 FROM source_revisions v WHERE v.entity_id=c.entity_id AND v.ordinal>1 AND v.repair=0),
 (SELECT count(*) FROM snapshot_media WHERE snapshot_id=c.snapshot_id)
   +(SELECT count(*) FROM snapshot_files WHERE snapshot_id=c.snapshot_id AND role<>'raw' AND mime_type LIKE 'image/%'),
 (SELECT count(*) FROM snapshot_files WHERE snapshot_id=c.snapshot_id AND role<>'raw' AND coalesce(mime_type,'') NOT LIKE 'image/%'),
 coalesce(a.text_length,0),
 ?5
FROM entity_current c
JOIN library_items li ON li.work_id=c.entity_id
JOIN works w ON w.id=c.entity_id
JOIN revision_snapshots s ON s.id=c.snapshot_id
JOIN source_revisions r ON r.id=s.revision_id
LEFT JOIN attachment_text_stats a ON a.snapshot_id=c.snapshot_id";
const COLUMNS: &str = "work_id,snapshot_id,edit_id,provider,external_key,content_type,title,author_name,saved_at,published_at,updated_at,text_length,logical_size,media_count,version_number,favorite,watching,has_cover,in_series,revised,image_count,file_count,attached_length,recipe";
/// `reading_positions` の行が読みかけか。読み終えた・位置を消した・本文の先頭のままの作品は含めない。
const PART_READ_SQL: &str = "cleared=0 AND finished=0
   AND NOT (json_extract(anchor_json,'$.kind')='page'
            AND json_extract(anchor_json,'$.page')=0
            AND json_extract(anchor_json,'$.ratio_ppm')=0)";
/// ページの問い合わせで、`COLUMNS` の後ろに付ける並べ替えの鍵の列の位置。
const VALUE_COLUMN: usize = 24;

/// 並べ替えの鍵。同じ値の中は作品の登録順で並べる。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkSort {
    /// 本文の検索の関連度。本文の検索の一覧（`list_works_matching`）でだけ使える。
    /// 続きの位置の値は関連度（非負の f64）のビット列で、非負の f64 はビット列の大小と
    /// 値の大小が一致する。
    Relevance,
    /// 携帯と共有する鍵。通信では鍵の名前をそのまま使う。
    #[serde(untagged)]
    Field(MobileWorkSort),
}

impl WorkSort {
    /// 向きを指さないときの向き。関連度は降順。
    pub fn ascending_by_default(self) -> bool {
        match self {
            Self::Relevance => false,
            Self::Field(sort) => sort.ascending_by_default(),
        }
    }

    /// 索引の式と一字一句同じにする。違うと索引を使わず全件を並べ替える。
    fn expression(self) -> &'static str {
        match self {
            Self::Relevance => "m.score",
            Self::Field(sort) => match sort {
                MobileWorkSort::Saved => "saved_at",
                MobileWorkSort::Published => "coalesce(published_at,saved_at)",
                MobileWorkSort::Updated => "coalesce(updated_at,published_at,saved_at)",
                MobileWorkSort::Title => "title COLLATE NOCASE",
                MobileWorkSort::Author => "author_name COLLATE NOCASE",
                MobileWorkSort::Length => "text_length",
                MobileWorkSort::Size => "logical_size",
                MobileWorkSort::Media => "media_count",
                MobileWorkSort::Version => "version_number",
                // 位置と日付を桁をそろえた文字列にして、一つの鍵で続きのページを引けるようにする。
                MobileWorkSort::SeriesOrder => "printf('%020d|%020d',coalesce((SELECT min(position) FROM snapshot_series WHERE snapshot_id=p.snapshot_id),9223372036854775807),coalesce(published_at,saved_at))",
            },
        }
    }

    fn is_plain_column(self) -> bool {
        !self.is_text()
            && !matches!(
                self,
                Self::Field(MobileWorkSort::Published | MobileWorkSort::Updated)
            )
    }

    fn is_text(self) -> bool {
        matches!(
            self,
            Self::Field(
                MobileWorkSort::Title | MobileWorkSort::Author | MobileWorkSort::SeriesOrder
            )
        )
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum SortValue {
    Number(i64),
    Text(String),
}

/// 本文の検索に一致した文書（`search_documents` の鍵）と関連度。棚の中核は全文索引を
/// 持たないので、検索の側が引いた結果をここへ渡し、一覧の表の上で絞り込みと突き合わせる。
#[derive(Clone, Debug)]
pub struct TextMatches(String);

impl TextMatches {
    pub fn new(matches: &[(i64, f32)]) -> Self {
        // 関連度は f32 を f64 にした値で渡す。f32 の短い表記で渡すと SQLite が別の f64 に
        // 読み、続きの位置の「同じ関連度」が一致しなくなる。
        let pairs: Vec<(i64, f64)> = matches
            .iter()
            // 数でない関連度は JSON に書けず、一致が丸ごと消える。順位の下に置いて残す。
            .map(|(key, score)| {
                (
                    *key,
                    if score.is_finite() {
                        f64::from(*score)
                    } else {
                        0.0
                    },
                )
            })
            .collect();
        Self(serde_json::to_string(&pairs).unwrap_or_else(|_| "[]".into()))
    }
}

/// 続きのページの位置。前のページの最後の行の鍵と作品。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkCursor {
    pub value: SortValue,
    pub work: LibraryId,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct WorkListQuery {
    pub sort: WorkSort,
    pub descending: bool,
    pub limit: usize,
    pub after: Option<WorkCursor>,
    /// ページ番号で開くときの読み飛ばす件数（`after` とは一緒に使えない）。
    pub offset: usize,
    pub filter: WorkFilter,
    /// 件数を数えるか。続きのページでは数え直さない。
    pub count: bool,
}

impl Default for WorkListQuery {
    fn default() -> Self {
        let sort = WorkSort::Field(MobileWorkSort::Saved);
        Self {
            sort,
            descending: !sort.ascending_by_default(),
            limit: 60,
            after: None,
            offset: 0,
            filter: WorkFilter::default(),
            count: true,
        }
    }
}

/// 一覧の絞り込み。項目はすべて「かつ」でつなぐ。空の項目は絞らない。
///
/// 気をつけるところ。
/// - 日付は利用者の暦日でなく、ミリ秒の範囲で受け取る（日の区切りは画面が決める）。
///   公開日・更新日は並べ替えと同じく、なければ保存日へ寄せた値で絞る。
/// - 作者の名前は、いま名乗っている名前のほかに、保存したどの版で名乗った名前でも引ける。
/// - 作者・シリーズは取得元の ID でなく、棚の ID（`person`・`series`）で指す。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct WorkFilter {
    pub provider: Option<String>,
    pub content_type: Option<String>,
    pub favorite: Option<bool>,
    pub watching: Option<bool>,
    /// 利用者がどこまで読んだか。
    pub reading: Option<ReadingFilter>,
    /// 有効な編集があるか。
    pub edited: Option<bool>,
    pub has_cover: Option<bool>,
    pub in_series: Option<bool>,
    pub media: Option<MediaFilter>,
    pub revision: Option<RevisionFilter>,
    pub acquisition: Option<AcquisitionFilter>,
    pub text_length: CountRange,
    pub media_count: CountRange,
    pub logical_size: CountRange,
    pub date: Option<DateRange>,
    /// このタグを持つ作品。取得元のタグと利用者のタグの両方を見る。
    pub tags: Vec<String>,
    /// `tags` のどれか一つでよいか（既定はすべて）。
    pub any_tag: bool,
    pub excluded_tags: Vec<String>,
    /// 作者の名前。
    pub authors: Vec<String>,
    pub excluded_authors: Vec<String>,
    pub person: Option<LibraryId>,
    pub series: Option<LibraryId>,
    /// この作品だけ。空なら一つも返さない（読みかけの棚など、画面だけが知る集まり）。
    pub works: Option<Vec<LibraryId>>,
}

/// 数の範囲。両端を含む。
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct CountRange {
    pub min: Option<u64>,
    pub max: Option<u64>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MediaFilter {
    /// 画像か添付がある。
    Any,
    /// 画像も添付もない。
    None,
    /// 画像がある（image/ の添付を含む）。
    Images,
    /// 画像でない添付がある。
    Files,
    ImagesAndFiles,
}

/// 読書の状態。どの作品も、三つのうちちょうど一つに入る。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ReadingFilter {
    /// 途中まで読んだ。
    Reading,
    /// 最後まで読んだ。
    Finished,
    /// まだ読んでいない（開いて先頭のままの作品も含む）。
    Unread,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RevisionFilter {
    /// 改稿を保存したか、改稿の候補が判断待ち。
    Revised,
    PendingRevision,
    SavedRevisions,
    FirstVersion,
}

/// 取得元の候補への判断（「要確認」）。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AcquisitionFilter {
    /// 保留も非表示もない。
    Complete,
    /// 保留がある。
    Attention,
    Incomplete,
    Unavailable,
    Restricted,
    Error,
    /// 利用者が見たうえで外した。
    Dismissed,
}

impl AcquisitionFilter {
    fn hold_kind(self) -> Option<&'static str> {
        match self {
            Self::Incomplete => Some("incomplete"),
            Self::Unavailable => Some("unavailable"),
            Self::Restricted => Some("restricted"),
            Self::Error => Some("error"),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DateField {
    Saved,
    Published,
    Updated,
}

/// 日時の範囲（ミリ秒）。`from` を含み、`until` を含まない。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct DateRange {
    pub field: DateField,
    pub from: Option<i64>,
    pub until: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct WorkCard {
    pub id: LibraryId,
    pub snapshot_id: LibraryId,
    pub edit_id: Option<LibraryId>,
    pub provider: String,
    pub external_key: String,
    pub content_type: String,
    pub title: String,
    pub author_name: String,
    pub saved_at: i64,
    pub published_at: Option<i64>,
    pub updated_at: Option<i64>,
    /// 添付から取り出した本文を含む、読める文字数。
    pub text_length: u64,
    /// `text_length` のうち、添付から取り出した分。取得元の値と比べるときは除く。
    #[serde(skip)]
    pub attached_length: u64,
    pub logical_size: u64,
    pub media_count: u64,
    pub version_number: u64,
    pub favorite: bool,
    pub watching: bool,
    /// 作者の改稿を保存したか。
    pub revised: bool,
    pub image_count: u64,
    pub file_count: u64,
    pub excerpt: Option<String>,
    pub tags: Vec<String>,
    pub cover: Option<Fingerprint>,
    pub series_title: Option<String>,
    pub series_position: Option<i64>,
    /// 取得元の作者の ID。カードの作者名から作者の画面へ移るのに使う。
    #[serde(default)]
    pub author_key: Option<String>,
    /// 作者のアイコンのファイル。カードの作者名の横に出す。
    #[serde(default)]
    pub author_icon: Option<Fingerprint>,
    /// 利用者の読書の状態。
    #[serde(default)]
    pub reading: Option<ReadingMark>,
}

/// 利用者がその作品をどこまで読んだか。まだ読んでいない作品には無い。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ReadingMark {
    /// 読みかけ。読みかけの棚に出る作品と同じ。
    Reading,
    /// 読み終えた。
    Finished,
}

/// 前後の作品を引いた並びの種類。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OrderKind {
    Collection,
    Series,
}

/// シリーズ・コレクションの中でどこまで読んだか。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GroupReading {
    pub total: usize,
    pub finished: usize,
    pub next: Option<GroupNext>,
}

/// 続きに開く作品。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GroupNext {
    pub work: LibraryId,
    /// 並びの中の番号（1 から）。
    pub position: usize,
    /// 読みかけなら、最後に位置を書いた時刻（ミリ秒）。
    pub read_at: Option<i64>,
}

/// 読む順のある並びの中での、ある作品の位置と前後の作品（`Library::work_neighbors`）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct WorkNeighbors {
    pub kind: OrderKind,
    /// コレクション・シリーズの棚の ID。
    pub id: LibraryId,
    /// コレクションの名前・シリーズの題。
    pub title: String,
    /// 1 から。
    pub position: usize,
    /// 棚にある作品の数。
    pub total: usize,
    pub previous: Option<WorkCard>,
    pub next: Option<WorkCard>,
}

/// 読む順のある一つの並びと、その順に並べた棚の作品。
struct ReadingOrder {
    kind: OrderKind,
    id: LibraryId,
    title: String,
    works: Vec<Vec<u8>>,
}

/// 次に読む作品の候補の、まとまりの種類。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum NextReadsKind {
    /// 読む順のないコレクション。
    Collection,
    /// 同じ作者。
    Author,
    /// 似たタグの、ほかの作者。
    Similar,
}

/// 次に読む作品の候補の、一つのまとまり（`Library::next_reads`）。
#[derive(Clone, Debug, PartialEq)]
pub struct NextReads {
    pub kind: NextReadsKind,
    /// コレクションの棚の ID。ほかのまとまりにはない。
    pub collection: Option<LibraryId>,
    /// コレクションか作者の名前。似たタグのまとまりは空。
    pub title: String,
    pub works: Vec<NextRead>,
}

/// 次に読む作品の候補の一件。
#[derive(Clone, Debug, PartialEq)]
pub struct NextRead {
    pub card: WorkCard,
    /// いま読んだ作品と共通するタグを、棚で珍しい順に `SHARED_TAGS_LIMIT` 個まで。
    pub shared_tags: Vec<String>,
}

/// 一つのまとまりで返す候補の数。画面は少しずつ入れ替えて見せる。
pub const NEXT_READS_LIMIT: usize = 18;
const SHARED_TAGS_LIMIT: usize = 3;
/// 似たタグのまとまりで、一人の作者から出す作品の数。
const SIMILAR_PER_AUTHOR: usize = 2;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkListPage {
    pub items: Vec<WorkCard>,
    pub next: Option<WorkCursor>,
    pub total: Option<u64>,
}

/// 次に読む作品の候補を選ぶあいだ、もう出した作品とシリーズを覚えておく。
struct Offers<'a> {
    conn: &'a Connection,
    /// 出した作品と、はじめから出さない作品。
    used: HashSet<Vec<u8>>,
    series: HashSet<Vec<u8>>,
}

impl Offers<'_> {
    /// 近い順の作品から選ぶ。`per_author` は一人の作者から出す数の上限。
    fn pick<'w>(
        &mut self,
        works: impl Iterator<Item = &'w Vec<u8>>,
        per_author: Option<usize>,
    ) -> Result<Vec<Vec<u8>>> {
        let mut authors: HashMap<Vec<u8>, usize> = HashMap::new();
        let mut picked = Vec::new();
        for work in works {
            if picked.len() == NEXT_READS_LIMIT {
                break;
            }
            if self.used.contains(work) {
                continue;
            }
            let series: Vec<Vec<u8>> = self
                .conn
                .prepare_cached("SELECT s.series_id FROM work_current_projection p JOIN snapshot_series s ON s.snapshot_id=p.snapshot_id WHERE p.work_id=?1 ORDER BY s.series_id")?
                .query_map([work], |r| r.get(0))?
                .collect::<std::result::Result<_, _>>()?;
            if series.iter().any(|one| self.series.contains(one)) {
                continue;
            }
            if let Some(limit) = per_author {
                let author: Option<Vec<u8>> = self
                    .conn
                    .prepare_cached("SELECT s.person_id FROM work_current_projection p JOIN snapshot_people s ON s.snapshot_id=p.snapshot_id WHERE p.work_id=?1 AND s.role IN ('author','creator') ORDER BY s.person_id LIMIT 1")?
                    .query_row([work], |r| r.get(0))
                    .optional()?;
                if let Some(author) = author {
                    let count = authors.entry(author).or_insert(0);
                    if *count == limit {
                        continue;
                    }
                    *count += 1;
                }
            }
            let first = match series.first() {
                Some(series) => Library::series_order(self.conn, series)?
                    .into_iter()
                    .find(|other| !self.used.contains(other)),
                None => None,
            };
            let chosen = first.unwrap_or_else(|| work.clone());
            self.series.extend(series);
            self.used.insert(chosen.clone());
            picked.push(chosen);
        }
        Ok(picked)
    }
}

/// ある写しとの、タグの近さ。
struct TagCloseness {
    /// 作品ごとの、共有するタグの重みの合計。
    scores: HashMap<Vec<u8>, f64>,
    /// 写しのタグの名前を重い順に。どの作品にもあるタグは入れない。
    tags: Vec<String>,
}

impl TagCloseness {
    /// タグの重みは珍しさ（棚の作品数 ÷ そのタグの作品数の対数）。
    fn of(conn: &Connection, snapshot: &[u8]) -> Result<Self> {
        let total: i64 = conn
            .prepare_cached("SELECT count(*) FROM work_current_projection")?
            .query_row([], |r| r.get(0))?;
        let tags: Vec<(Vec<u8>, String)> = conn
            .prepare_cached("SELECT t.id,t.name FROM snapshot_tags s JOIN tags t ON t.id=s.tag_id WHERE s.snapshot_id=?1 ORDER BY t.id")?
            .query_map([snapshot], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?;
        let mut statement = conn.prepare_cached("SELECT p.work_id FROM snapshot_tags t JOIN work_current_projection p ON p.snapshot_id=t.snapshot_id WHERE t.tag_id=?1")?;
        let mut scores = HashMap::new();
        let mut names = Vec::new();
        for (tag, name) in tags {
            let works: Vec<Vec<u8>> = statement
                .query_map([&tag], |r| r.get(0))?
                .collect::<std::result::Result<_, _>>()?;
            let weight = (total as f64 / works.len().max(1) as f64).ln();
            if weight > 0.0 {
                names.push((weight, name));
            }
            for work in works {
                *scores.entry(work).or_insert(0.0) += weight;
            }
        }
        names.sort_by(|a, b| b.0.total_cmp(&a.0));
        Ok(Self {
            scores,
            tags: names.into_iter().map(|(_, name)| name).collect(),
        })
    }

    fn score(&self, work: &[u8]) -> f64 {
        self.scores.get(work).copied().unwrap_or(0.0)
    }

    fn shared(&self, tags: &[String]) -> Vec<String> {
        self.tags
            .iter()
            .filter(|tag| tags.contains(tag))
            .take(SHARED_TAGS_LIMIT)
            .cloned()
            .collect()
    }
}

fn id(bytes: Vec<u8>) -> Result<LibraryId> {
    LibraryId::from_slice(&bytes).map_err(|_| Error::Integrity("一覧の識別子が不正です".into()))
}

fn size(value: i64) -> Result<u64> {
    u64::try_from(value).map_err(|_| Error::Integrity("一覧の数が負です".into()))
}

type Row = (
    Vec<u8>,
    Vec<u8>,
    Option<Vec<u8>>,
    String,
    String,
    String,
    String,
    String,
    i64,
    Option<i64>,
    Option<i64>,
    [i64; 7],
    [bool; 3],
);

/// `COLUMNS` の順に読む。作り方の版（最後の列）は読まない。
fn read_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Row> {
    Ok((
        r.get(0)?,
        r.get(1)?,
        r.get(2)?,
        r.get(3)?,
        r.get(4)?,
        r.get(5)?,
        r.get(6)?,
        r.get(7)?,
        r.get(8)?,
        r.get(9)?,
        r.get(10)?,
        [
            r.get(11)?,
            r.get(12)?,
            r.get(13)?,
            r.get(14)?,
            r.get(20)?,
            r.get(21)?,
            r.get(22)?,
        ],
        // 表紙とシリーズの有無（17・18）は絞り込みのための列で、カードは表紙とシリーズの値を持つ。
        [r.get(15)?, r.get(16)?, r.get(19)?],
    ))
}

fn card(row: Row) -> Result<WorkCard> {
    let (
        work,
        snapshot,
        edit,
        provider,
        external_key,
        content_type,
        title,
        author_name,
        saved_at,
        published_at,
        updated_at,
        numbers,
        [favorite, watching, revised],
    ) = row;
    Ok(WorkCard {
        id: id(work)?,
        snapshot_id: id(snapshot)?,
        edit_id: edit.map(id).transpose()?,
        provider,
        external_key,
        content_type,
        title,
        author_name,
        saved_at,
        published_at,
        updated_at,
        text_length: size(numbers[0])?,
        attached_length: size(numbers[6])?,
        logical_size: size(numbers[1])?,
        media_count: size(numbers[2])?,
        version_number: size(numbers[3])?,
        favorite,
        watching,
        revised,
        image_count: size(numbers[4])?,
        file_count: size(numbers[5])?,
        excerpt: None,
        tags: Vec::new(),
        cover: None,
        series_title: None,
        series_position: None,
        author_key: None,
        author_icon: None,
        reading: None,
    })
}

/// 一ページを引く問い合わせ。件数は絞り込みの値だけ、ページは続きの位置と上限まで使う。
pub(super) struct PageSql {
    pub(super) count: String,
    pub(super) page: String,
    pub(super) values: Vec<Box<dyn ToSql>>,
    pub(super) filter_values: usize,
}

/// 絞り込みの条件と、その値。値は `?番号` で指す。
struct Conditions {
    filters: Vec<String>,
    values: Vec<Box<dyn ToSql>>,
}

impl Conditions {
    fn bind(&mut self, value: impl ToSql + 'static) -> String {
        self.values.push(Box::new(value));
        format!("?{}", self.values.len())
    }

    /// 名前の集まりは JSON の配列一つで渡す。数で SQL の形が変わらず、問い合わせを使い回せる。
    fn bind_names(&mut self, names: &[String]) -> String {
        self.bind(serde_json::Value::from(names.to_vec()).to_string())
    }

    fn range(&mut self, column: &str, range: CountRange) {
        let clamp = |n: u64| i64::try_from(n).unwrap_or(i64::MAX);
        if let Some(min) = range.min {
            let value = self.bind(clamp(min));
            self.filters.push(format!("p.{column}>={value}"));
        }
        if let Some(max) = range.max {
            let value = self.bind(clamp(max));
            self.filters.push(format!("p.{column}<={value}"));
        }
    }

    fn flag(&mut self, condition: Option<bool>, yes: &str) {
        match condition {
            Some(true) => self.filters.push(yes.to_owned()),
            Some(false) => self.filters.push(format!("NOT {yes}")),
            None => {}
        }
    }
}

/// 前後の空白を除き、空の名前を捨てる。
fn names(values: &[String]) -> Vec<String> {
    let mut names: Vec<String> = values
        .iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    names.sort();
    names.dedup();
    names
}

/// タグごとに、付いている保存版の数。少ないタグは作品を保存版の索引から集め、多いタグは一覧を
/// 順に読みながら作品ごとに確かめる。全棚（2.8 万作品）の件数と最初のページで、459 作品のタグは
/// 索引から集めると 0.2ms、順に読むと 13ms。2.3 万作品のタグは逆に、索引から集めて並べ直すと
/// 50ms、順に読むと 13ms だった。SQLite は部分の問い合わせが返す数を知らないので、こちらで数えて選ぶ。
#[derive(Default)]
pub(super) struct TagReach {
    snapshots: BTreeMap<String, i64>,
    shelf: i64,
}

impl TagReach {
    fn measure(conn: &Connection, filter: &WorkFilter) -> Result<Self> {
        let tags = names(&filter.tags);
        if tags.is_empty() {
            return Ok(Self::default());
        }
        let set = serde_json::to_string(&tags).map_err(|e| Error::Integrity(e.to_string()))?;
        let mut statement = conn.prepare_cached(
            "SELECT t.name,count(*) FROM tags t JOIN snapshot_tags st ON st.tag_id=t.id
             WHERE t.name IN (SELECT value FROM json_each(?1)) GROUP BY t.name",
        )?;
        let snapshots = statement
            .query_map([set], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let shelf = conn
            .prepare_cached("SELECT count(*) FROM work_current_projection")?
            .query_row([], |r| r.get(0))?;
        Ok(Self { snapshots, shelf })
    }

    /// 棚の 10 分の 1 より少なければ索引から集める。索引から集めるのは当てはまる数に比例し、
    /// 順に読むのは棚の大きさに比例する。全棚の 4,060 作品のタグ（7 分の 1）は、多いタグと
    /// 重ねたときに順に読むほうが速かった（13ms と 24ms）。数えていなければ（`default`）順に読む。
    fn narrow(&self, tags: &[String]) -> bool {
        let reach: i64 = tags
            .iter()
            .map(|t| self.snapshots.get(t).copied().unwrap_or(0))
            .sum();
        reach.saturating_mul(10) < self.shelf
    }
}

/// いまの保存版か利用者がこのタグ（JSON の配列 `set` のどれか）を付けた作品。
///
/// `narrow` なら、タグの付いた保存版を集めて一覧の保存版の索引で引く。そうでなければ、タグの
/// ID を先に引いておき、一覧を読みながら作品ごとに主キー（保存版・タグ）を引いて確かめる。
/// 集めた保存版を作品ごとに照らす形は、2.3 万件の集まりを毎回作るので件数とページで 25ms かかった。
fn tagged(set: &str, owner: &str, narrow: bool) -> String {
    if narrow {
        format!(
            "(p.snapshot_id IN (SELECT st.snapshot_id FROM tags t JOIN snapshot_tags st ON st.tag_id=t.id WHERE t.name IN (SELECT value FROM json_each({set})))
              OR p.work_id IN (SELECT wt.work_id FROM user_tags u JOIN work_user_tags wt ON wt.user_id=u.user_id AND wt.tag_id=u.id WHERE u.user_id={owner} AND u.name IN (SELECT value FROM json_each({set}))))"
        )
    } else {
        format!(
            "(EXISTS(SELECT 1 FROM snapshot_tags st WHERE st.snapshot_id=p.snapshot_id AND st.tag_id IN (SELECT id FROM tags WHERE name IN (SELECT value FROM json_each({set}))))
              OR EXISTS(SELECT 1 FROM work_user_tags wt WHERE wt.work_id=p.work_id AND wt.user_id={owner} AND wt.tag_id IN (SELECT id FROM user_tags WHERE user_id={owner} AND name IN (SELECT value FROM json_each({set})))))"
        )
    }
}

/// いまの名前か、保存したどれかの版で名乗った名前（JSON の配列 `set` のどれか）の作者の作品。
/// 名前は大文字小文字まで同じものだけ。大文字小文字を区別しない項は作者の並べ替えの索引で
/// 候補を集めるためで、区別する項で正確に絞る（両方を索引で引けると、SQLite は二つの集まりを
/// 合わせる形を選べる。全棚で 7ms が 0.9ms）。
fn authored(set: &str) -> String {
    format!(
        "((p.author_name COLLATE NOCASE IN (SELECT value FROM json_each({set})) AND p.author_name IN (SELECT value FROM json_each({set})))
          OR p.snapshot_id IN (SELECT snapshot_id FROM snapshot_people WHERE person_id IN (SELECT person_id FROM snapshot_people WHERE display_name IN (SELECT value FROM json_each({set})))))"
    )
}

/// 候補は件数が少ないので、当てはまる作品を一度集めてから一覧と突き合わせる。作品ごとに
/// 候補を引く形だと、SQLite が判断の索引を選んで全作品ぶん候補をなめていた（全棚で 178ms）。
fn candidates(condition: &str) -> String {
    format!("p.work_id IN (SELECT work_id FROM discovery_candidates WHERE {condition})")
}

impl WorkFilter {
    fn conditions(&self, owner: LibraryId, reach: &TagReach) -> Conditions {
        let mut c = Conditions {
            filters: Vec::new(),
            values: Vec::new(),
        };
        if let Some(provider) = &self.provider {
            let value = c.bind(provider.clone());
            c.filters.push(format!("p.provider={value}"));
        }
        if let Some(content_type) = &self.content_type {
            let value = c.bind(content_type.clone());
            c.filters.push(format!("p.content_type={value}"));
        }
        // 旗は値を SQL に直接書く。部分索引（少ない側だけの索引）は、値が埋め込まれているときに
        // しか使えない。
        c.flag(self.favorite, "p.favorite=1");
        c.flag(self.watching, "p.watching=1");
        if let Some(reading) = self.reading {
            let owner = c.bind(owner.as_bytes().to_vec());
            c.filters.push(format!(
                "p.work_id {} (SELECT work_id FROM reading_positions WHERE user_id={owner} AND {})",
                if reading == ReadingFilter::Unread {
                    "NOT IN"
                } else {
                    "IN"
                },
                match reading {
                    ReadingFilter::Reading => PART_READ_SQL.to_owned(),
                    ReadingFilter::Finished => "finished=1".to_owned(),
                    ReadingFilter::Unread => format!("(finished=1 OR ({PART_READ_SQL}))"),
                }
            ));
        }
        if let Some(works) = &self.works {
            let ids: Vec<String> = works.iter().map(|id| id.simple().to_string()).collect();
            let value = c.bind_names(&ids);
            c.filters.push(format!(
                "p.work_id IN (SELECT unhex(value) FROM json_each({value}))"
            ));
        }
        c.flag(self.edited, "p.edit_id IS NOT NULL");
        // 少ない側（表紙なし）に部分索引がある。
        c.flag(self.has_cover.map(|b| !b), "p.has_cover=0");
        c.flag(self.in_series, "p.in_series=1");
        match self.media {
            Some(MediaFilter::Any) => c.filters.push("p.media_count>0".into()),
            Some(MediaFilter::None) => c.filters.push("p.media_count=0".into()),
            Some(MediaFilter::Images) => c.filters.push("p.image_count>0".into()),
            Some(MediaFilter::Files) => c.filters.push("p.file_count>0".into()),
            Some(MediaFilter::ImagesAndFiles) => {
                c.filters.push("p.image_count>0".into());
                c.filters.push("p.file_count>0".into());
            }
            None => {}
        }
        let pending = candidates("kind='revision' AND decision='pending'");
        match self.revision {
            Some(RevisionFilter::Revised) => c.filters.push(format!("(p.revised=1 OR {pending})")),
            Some(RevisionFilter::PendingRevision) => c.filters.push(pending),
            Some(RevisionFilter::SavedRevisions) => c.filters.push("p.revised=1".into()),
            Some(RevisionFilter::FirstVersion) => c.filters.push("p.revised=0".into()),
            None => {}
        }
        if let Some(acquisition) = self.acquisition {
            let filter = match acquisition {
                AcquisitionFilter::Complete => {
                    format!("NOT {}", candidates("decision IN ('held','dismissed')"))
                }
                AcquisitionFilter::Attention => candidates("decision='held'"),
                AcquisitionFilter::Dismissed => candidates("decision='dismissed'"),
                kind => {
                    let value = c.bind(kind.hold_kind().unwrap_or_default());
                    candidates(&format!("decision='held' AND hold_kind={value}"))
                }
            };
            c.filters.push(filter);
        }
        c.range("text_length", self.text_length);
        c.range("media_count", self.media_count);
        c.range("logical_size", self.logical_size);
        if let Some(date) = self.date {
            let key = WorkSort::Field(match date.field {
                DateField::Saved => MobileWorkSort::Saved,
                DateField::Published => MobileWorkSort::Published,
                DateField::Updated => MobileWorkSort::Updated,
            })
            .expression();
            if let Some(from) = date.from {
                let value = c.bind(from);
                c.filters.push(format!("{key}>={value}"));
            }
            if let Some(until) = date.until {
                let value = c.bind(until);
                c.filters.push(format!("{key}<{value}"));
            }
        }
        let tags = names(&self.tags);
        if !tags.is_empty() {
            let owner = c.bind(owner.as_bytes().to_vec());
            if self.any_tag {
                let set = c.bind_names(&tags);
                c.filters.push(tagged(&set, &owner, reach.narrow(&tags)));
            } else {
                for tag in tags {
                    let narrow = reach.narrow(std::slice::from_ref(&tag));
                    let set = c.bind_names(&[tag]);
                    c.filters.push(tagged(&set, &owner, narrow));
                }
            }
        }
        let excluded = names(&self.excluded_tags);
        if !excluded.is_empty() {
            let owner = c.bind(owner.as_bytes().to_vec());
            let set = c.bind_names(&excluded);
            // 除くタグは残る作品を数えるので、集めても速くならない。作品ごとに確かめる。
            c.filters
                .push(format!("NOT {}", tagged(&set, &owner, false)));
        }
        let authors = names(&self.authors);
        if !authors.is_empty() {
            let set = c.bind_names(&authors);
            c.filters.push(authored(&set));
        }
        let excluded = names(&self.excluded_authors);
        if !excluded.is_empty() {
            let set = c.bind_names(&excluded);
            c.filters.push(format!("NOT {}", authored(&set)));
        }
        if let Some(person) = self.person {
            let value = c.bind(person.as_bytes().to_vec());
            c.filters.push(format!(
                "p.snapshot_id IN (SELECT snapshot_id FROM snapshot_people WHERE person_id={value})"
            ));
        }
        if let Some(series) = self.series {
            let value = c.bind(series.as_bytes().to_vec());
            c.filters.push(format!(
                "p.snapshot_id IN (SELECT snapshot_id FROM snapshot_series WHERE series_id={value})"
            ));
        }
        c
    }
}

impl PageSql {
    pub(super) fn new(
        query: &WorkListQuery,
        owner: LibraryId,
        limit: usize,
        reach: &TagReach,
        matches: Option<&TextMatches>,
    ) -> Result<Self> {
        let key = query.sort.expression();
        let relevance = query.sort == WorkSort::Relevance;
        let Conditions {
            mut filters,
            mut values,
        } = query.filter.conditions(owner, reach);
        let mut from = "work_current_projection p".to_owned();
        match matches {
            Some(matches) => {
                values.push(Box::new(matches.0.clone()));
                let set = format!(
                    "json_each(?{}) j JOIN search_documents d ON d.doc_key=j.value->>0",
                    values.len()
                );
                if relevance {
                    // 関連度で並べるときは一致した作品から引く（関連度は一致の側にしかない）。
                    from = format!(
                        "work_current_projection p JOIN (SELECT d.work_id AS matched_work,j.value->>1 AS score FROM {set}) m ON m.matched_work=p.work_id"
                    );
                } else {
                    // ほかの鍵で並べるときは絞り込みの一つとして扱い、並べ替えの索引を使えるようにする。
                    filters.push(format!("p.work_id IN (SELECT d.work_id FROM {set})"));
                }
            }
            None if relevance => {
                return Err(Error::Unsupported(
                    "関連度の順は本文の検索の一覧でだけ使えます".into(),
                ))
            }
            None => {}
        }
        let filter_values = values.len();
        let clause = |filters: &[String]| {
            if filters.is_empty() {
                String::new()
            } else {
                format!(" WHERE {}", filters.join(" AND "))
            }
        };
        let count = format!("SELECT count(*) FROM {from}{}", clause(&filters));
        let direction = if query.descending { "DESC" } else { "ASC" };
        if let Some(after) = &query.after {
            match (&after.value, query.sort.is_text()) {
                (SortValue::Text(value), true) => values.push(Box::new(value.clone())),
                (SortValue::Number(bits), false) if relevance => {
                    values.push(Box::new(f64::from_bits(*bits as u64)))
                }
                (SortValue::Number(value), false) => values.push(Box::new(*value)),
                _ => {
                    return Err(Error::Integrity(
                        "続きの位置が並べ替えの鍵と合いません".into(),
                    ))
                }
            }
            values.push(Box::new(after.work.as_bytes().to_vec()));
            let operator = if query.descending { "<" } else { ">" };
            let (value, work) = (values.len() - 1, values.len());
            // 列そのものの鍵は、組の比較で索引の途中から読める（同じ値が数万件あっても速い）。
            // 式や照合規則つきの鍵は、組の比較だと SQLite が索引を頭からなめるので、
            // 鍵の範囲で索引を絞ってから、同じ値の中を作品で絞る。
            filters.push(if query.sort.is_plain_column() {
                format!("({key},work_id){operator}(?{value},?{work})")
            } else {
                format!("{key}{operator}=?{value} AND ({key}{operator}?{value} OR work_id{operator}?{work})")
            });
        }
        if query.offset > 0 && query.after.is_some() {
            return Err(Error::Unsupported(
                "ページ番号と続きの位置は一緒に使えません".into(),
            ));
        }
        if query.offset > OFFSET_LIMIT {
            return Err(Error::Unsupported(format!(
                "ページ番号で読み飛ばせるのは {OFFSET_LIMIT} 件までです"
            )));
        }
        values.push(Box::new(limit as i64 + 1));
        values.push(Box::new(query.offset as i64));
        let value_column = key.trim_end_matches(" COLLATE NOCASE");
        let page = format!(
            "SELECT {COLUMNS},{value_column} FROM {from}{} ORDER BY {key} {direction},work_id {direction} LIMIT ?{} OFFSET ?{}",
            clause(&filters),
            values.len() - 1,
            values.len()
        );
        Ok(Self {
            count,
            page,
            values,
            filter_values,
        })
    }
}

impl WorkCard {
    /// 取得元が返した本文の文字数。添付から取り出した分は piep が作った量なので、改稿の比較には入れない。
    pub fn source_text_length(&self) -> i64 {
        self.text_length.saturating_sub(self.attached_length) as i64
    }
}

impl Library {
    /// 保存履歴には現在版でなく、その取得で確定した版の題・字数・版番号を使う。
    pub fn work_snapshot_summary(
        &self,
        work: LibraryId,
        snapshot: LibraryId,
    ) -> Result<(String, i64, i64)> {
        let conn = self.reader()?;
        let (title, length, revision): (String, i64, i64) = conn.query_row(
            "SELECT CAST(coalesce(json_extract(s.metadata_json,'$.title'),'') AS TEXT),
                    coalesce(t.text_length,
                      CASE json_type(s.metadata_json,'$.text_length')
                        WHEN 'integer' THEN max(json_extract(s.metadata_json,'$.text_length'),0)
                      END,0),
                    r.ordinal
             FROM revision_snapshots s JOIN source_revisions r ON r.id=s.revision_id
             LEFT JOIN body_text_stats t ON t.file_id=s.body_file_id
             WHERE s.entity_id=?1 AND s.id=?2 AND s.published=1",
            params![work.as_bytes().as_slice(), snapshot.as_bytes().as_slice()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        Ok((title.trim().to_owned(), length, revision))
    }

    /// 一作品の一覧の行を作り直す。保存・編集・お気に入りなど、行の値を変える書き込みの中で呼ぶ。
    pub(crate) fn refresh_work_list(&self, tx: &Connection, work: LibraryId) -> Result<()> {
        let edit: Option<(Vec<u8>, Vec<u8>)> = tx
            .query_row(
                "SELECT d.active_id,r.content_file_id FROM edit_documents d JOIN edit_revisions r ON r.id=d.active_id WHERE d.work_id=?1 AND d.user_id=?2",
                params![work.as_bytes().as_slice(), self.id.as_bytes().as_slice()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let (edit, title) = match edit {
            Some((edit, file)) => (Some(edit), self.edit_title(tx, &file)?),
            None => (None, None),
        };
        tx.execute(
            "DELETE FROM work_current_projection WHERE work_id=?1",
            [work.as_bytes().as_slice()],
        )?;
        tx.prepare_cached(&format!(
            "INSERT INTO work_current_projection({COLUMNS}) {ROW_SQL} WHERE c.entity_id=?1"
        ))?
        .execute(params![
            work.as_bytes().as_slice(),
            self.id.as_bytes().as_slice(),
            edit,
            title,
            RECIPE
        ])?;
        Ok(())
    }

    /// 一覧を全部作り直す。編集のない作品は一度の問い合わせで、編集のある作品だけを一つずつ。
    pub(super) fn rebuild_work_list(&self, tx: &Connection) -> Result<()> {
        tx.execute("DELETE FROM work_current_projection", [])?;
        tx.execute(
            &format!("INSERT INTO work_current_projection({COLUMNS}) {ROW_SQL}"),
            params![
                None::<Vec<u8>>,
                self.id.as_bytes().as_slice(),
                None::<Vec<u8>>,
                None::<String>,
                RECIPE
            ],
        )?;
        let edited = tx
            .prepare(
                "SELECT work_id FROM edit_documents WHERE user_id=?1 AND active_id IS NOT NULL",
            )?
            .query_map([self.id.as_bytes().as_slice()], |r| r.get::<_, Vec<u8>>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        for work in edited {
            self.refresh_work_list(tx, id(work)?)?;
        }
        Ok(())
    }

    /// 作品の絞り込みを、一覧の表（`work_current_projection p`）への条件と値（`?1` から）にする。
    /// 条件がなければ `1`。作者・シリーズの一覧が、作品と同じ意味の条件で数を絞るのに使う。
    pub fn work_filter_sql(
        &self,
        conn: &Connection,
        filter: &WorkFilter,
    ) -> Result<(String, Vec<Box<dyn ToSql>>)> {
        let reach = TagReach::measure(conn, filter)?;
        let c = filter.conditions(self.id, &reach);
        let sql = if c.filters.is_empty() {
            "1".to_owned()
        } else {
            c.filters.join(" AND ")
        };
        Ok((sql, c.values))
    }

    /// 一覧の行が欠けているか、作り方が古ければ作り直す。書き込みで開いたときに一度だけ確かめる。
    pub(super) fn ensure_work_list(&self) -> Result<()> {
        let mut conn = self.conn.lock().map_err(|_| Error::Busy)?;
        let stale: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM library_items li LEFT JOIN work_current_projection p ON p.work_id=li.work_id WHERE p.work_id IS NULL OR p.recipe<>?1)",
            [RECIPE],
            |r| r.get(0),
        )?;
        if stale {
            let tx = conn.transaction()?;
            self.rebuild_work_list(&tx)?;
            tx.commit()?;
        }
        // 絞り込みは「少ない側の部分索引から引いて並べ直す」か「並べ替えの索引を順に読む」かを、
        // 統計の件数で選ぶ。統計がないと、お気に入りが 0 件でも全作品を読む。読む量を区切った
        // 概算で足り、変わりが少なければ何もしない。
        conn.execute_batch(if stale {
            "PRAGMA analysis_limit=1000; ANALYZE;"
        } else {
            "PRAGMA analysis_limit=1000; PRAGMA optimize=0x10002;"
        })?;
        Ok(())
    }

    /// 一覧の全行が、いまの保存状態から作った値と一致するかを確かめる。
    pub(crate) fn verify_work_list(&self, conn: &Connection) -> Result<()> {
        let missing: i64 = conn.query_row(
            "SELECT count(*) FROM library_items li LEFT JOIN work_current_projection p ON p.work_id=li.work_id WHERE p.work_id IS NULL",
            [],
            |r| r.get(0),
        )?;
        let orphan: i64 = conn.query_row(
            "SELECT count(*) FROM work_current_projection p LEFT JOIN library_items li ON li.work_id=p.work_id WHERE li.work_id IS NULL",
            [],
            |r| r.get(0),
        )?;
        let uncounted: i64 = conn.query_row(
            "SELECT count(*) FROM work_current_projection p JOIN revision_snapshots s ON s.id=p.snapshot_id LEFT JOIN body_text_stats t ON t.file_id=s.body_file_id WHERE s.body_file_id IS NOT NULL AND t.file_id IS NULL",
            [],
            |r| r.get(0),
        )?;
        if uncounted != 0 {
            return Err(Error::Integrity(format!(
                "本文の文字数を数えていない作品が {uncounted} 件あります"
            )));
        }
        if missing != 0 || orphan != 0 {
            return Err(Error::Integrity(format!(
                "一覧の行がライブラリと一致しません（欠け {missing}・余り {orphan}）"
            )));
        }
        let edited: std::collections::HashMap<Vec<u8>, (Vec<u8>, Vec<u8>)> = conn
            .prepare("SELECT d.work_id,d.active_id,r.content_file_id FROM edit_documents d JOIN edit_revisions r ON r.id=d.active_id WHERE d.user_id=?1")?
            .query_map([self.id.as_bytes().as_slice()], |r| {
                Ok((r.get(0)?, (r.get(1)?, r.get(2)?)))
            })?
            .collect::<std::result::Result<_, _>>()?;
        // 編集のない作品は一度に比べる。値の食い違いは EXCEPT の両向きで見つける。
        let differing: i64 = conn.query_row(
            &format!(
                "SELECT count(*) FROM (
                   SELECT * FROM ({ROW_SQL}) WHERE NOT EXISTS(SELECT 1 FROM edit_documents d WHERE d.work_id=entity_id AND d.user_id=?2 AND d.active_id IS NOT NULL)
                   EXCEPT SELECT {COLUMNS} FROM work_current_projection)"
            ),
            params![
                None::<Vec<u8>>,
                self.id.as_bytes().as_slice(),
                None::<Vec<u8>>,
                None::<String>,
                RECIPE
            ],
            |r| r.get(0),
        )?;
        if differing != 0 {
            return Err(Error::Integrity(format!(
                "一覧の {differing} 行が保存状態と一致しません"
            )));
        }
        for (work, (edit, file)) in edited {
            let title = self.edit_title(conn, &file)?;
            let same: bool = conn.query_row(
                &format!(
                    "SELECT EXISTS(SELECT * FROM ({ROW_SQL} WHERE c.entity_id=?1) INTERSECT SELECT {COLUMNS} FROM work_current_projection WHERE work_id=?1)"
                ),
                params![work, self.id.as_bytes().as_slice(), edit, title, RECIPE],
                |r| r.get(0),
            )?;
            if !same {
                return Err(Error::Integrity(
                    "編集のある作品の一覧の行が一致しません".into(),
                ));
            }
        }
        Ok(())
    }

    /// 一作品のカード。作品の詳細の画面の見出しに使う。棚にない作品は見つからない扱い。
    pub fn work_card(&self, work: LibraryId) -> Result<WorkCard> {
        let conn = self.reader()?;
        Self::card_of(&conn, self.id, work.as_bytes())
    }

    /// 棚にある作品の指定した写しの表紙。写しを省くと今の版を使う。
    pub fn work_cover(
        &self,
        work: LibraryId,
        snapshot: Option<LibraryId>,
    ) -> Result<Option<Fingerprint>> {
        let conn = self.reader()?;
        let snapshot = conn
            .prepare_cached(
                "SELECT s.id FROM work_current_projection w
                 JOIN revision_snapshots s ON s.id=coalesce(?2,w.snapshot_id) AND s.entity_id=w.work_id
                 WHERE w.work_id=?1 AND s.published=1",
            )?
            .query_row(
                params![
                    work.as_bytes().as_slice(),
                    snapshot.as_ref().map(|id| id.as_bytes().as_slice())
                ],
                |r| r.get::<_, Vec<u8>>(0),
            )
            .optional()?
            .ok_or(Error::ResourceUnavailable)?;
        Self::snapshot_cover(&conn, &snapshot)
    }

    /// 一覧の一件の形で、いくつかの作品をまとめて引く。棚に今の版の無い作品は `None`。
    pub fn work_cards(&self, works: &[LibraryId]) -> Result<Vec<Option<WorkCard>>> {
        let conn = self.reader()?;
        works
            .iter()
            .map(
                |work| match Self::card_of(&conn, self.id, work.as_bytes()) {
                    Ok(card) => Ok(Some(card)),
                    Err(Error::ResourceUnavailable) => Ok(None),
                    Err(error) => Err(error),
                },
            )
            .collect()
    }

    fn card_of(conn: &Connection, owner: LibraryId, work: &[u8]) -> Result<WorkCard> {
        let row = conn
            .prepare_cached(&format!(
                "SELECT {COLUMNS} FROM work_current_projection WHERE work_id=?1"
            ))?
            .query_row([work], read_row)
            .optional()?
            .ok_or(Error::ResourceUnavailable)?;
        Self::work_card_from_conn(conn, owner, card(row)?)
    }

    /// 読む順のある並び（読む順ありのコレクションとシリーズ）ごとの、位置と前後の作品。
    /// 前も後もない並び（その作品だけ）は返さない。
    ///
    /// コレクションは並べた順、シリーズは取得元の話数（ないものは後ろ）から公開日で並べる。
    /// 公開日のない作品は保存日で並べる。どれも今の版の所属で引く（古い版でだけシリーズに
    /// いた作品は入れない）。
    pub fn work_neighbors(&self, work: LibraryId) -> Result<Vec<WorkNeighbors>> {
        let conn = self.reader()?;
        let current = work.as_bytes().as_slice();
        let snapshot = Self::listed_snapshot(&conn, current)?;
        let mut found = Vec::new();
        for ReadingOrder {
            kind,
            id,
            title,
            works: order,
        } in Self::reading_orders(&conn, current, &snapshot)?
        {
            let Some(index) = order.iter().position(|work| work.as_slice() == current) else {
                continue;
            };
            if order.len() < 2 {
                continue;
            }
            let card = |place: Option<usize>| {
                place
                    .and_then(|place| order.get(place))
                    .map(|work| Self::card_of(&conn, self.id, work))
                    .transpose()
            };
            found.push(WorkNeighbors {
                kind,
                id,
                title,
                position: index + 1,
                total: order.len(),
                previous: card(index.checked_sub(1))?,
                next: card(Some(index + 1))?,
            });
        }
        Ok(found)
    }

    /// `user` が読みかけの作品と、最後に位置を書いた時刻（新しい順）。棚に無い作品は含めない。
    pub fn recent_reading(&self, user: LibraryId, limit: usize) -> Result<Vec<(LibraryId, i64)>> {
        self.read_works(user, PART_READ_SQL, limit)
    }

    /// `user` が最後に読み終えた作品と、その時刻。
    pub fn last_finished(&self, user: LibraryId) -> Result<Option<(LibraryId, i64)>> {
        Ok(self.read_works(user, "finished=1", 1)?.pop())
    }

    fn read_works(
        &self,
        user: LibraryId,
        state: &str,
        limit: usize,
    ) -> Result<Vec<(LibraryId, i64)>> {
        let conn = self.reader()?;
        let mut statement = conn.prepare_cached(&format!(
            "SELECT work_id,updated_at FROM reading_positions
             WHERE user_id=?1 AND {state} AND work_id IN (SELECT work_id FROM work_current_projection)
             ORDER BY updated_at DESC,work_id LIMIT ?2"
        ))?;
        let rows = statement.query_map(
            params![
                user.as_bytes().as_slice(),
                i64::try_from(limit).unwrap_or(i64::MAX)
            ],
            |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get(1)?)),
        )?;
        rows.map(|row| {
            let (work, at) = row?;
            Ok((id(work)?, at))
        })
        .collect()
    }

    /// シリーズ・コレクションの中で、`user` がどこまで読んだかと、続きに開く作品。
    ///
    /// 最後に触れた作品が読みかけならそれ、読み終えていればその後ろのまだ開いていない作品。
    /// 後ろに無ければ、ほかの読みかけ、まだ開いていない最初の作品の順に選ぶ。まだ何も
    /// 読んでいなければ先頭。全部読み終えていれば `next` は無い。
    pub fn group_reading(
        &self,
        kind: OrderKind,
        group: LibraryId,
        user: LibraryId,
    ) -> Result<GroupReading> {
        let conn = self.reader()?;
        let order = match kind {
            OrderKind::Series => Self::series_order(&conn, group.as_bytes())?,
            OrderKind::Collection => Self::collection_order(&conn, group.as_bytes())?,
        };
        let mut statement = conn.prepare_cached(&format!(
            "SELECT finished,updated_at FROM reading_positions
             WHERE work_id=?1 AND user_id=?2 AND (finished=1 OR ({PART_READ_SQL}))"
        ))?;
        let states: Vec<Option<(bool, i64)>> = order
            .iter()
            .map(|work| {
                statement
                    .query_row(params![work, user.as_bytes().as_slice()], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })
                    .optional()
            })
            .collect::<std::result::Result<_, _>>()?;
        let latest = |finished: Option<bool>| {
            states
                .iter()
                .enumerate()
                .filter_map(|(index, state)| state.map(|(done, at)| (index, done, at)))
                .filter(|(_, done, _)| finished.is_none_or(|wanted| wanted == *done))
                .max_by_key(|(_, _, at)| *at)
        };
        let unopened = |from: usize| (from..states.len()).find(|index| states[*index].is_none());
        let next = match latest(None) {
            None => unopened(0),
            Some((index, false, _)) => Some(index),
            Some((index, true, _)) => unopened(index + 1)
                .or_else(|| latest(Some(false)).map(|(index, _, _)| index))
                .or_else(|| unopened(0)),
        };
        Ok(GroupReading {
            total: order.len(),
            finished: states.iter().flatten().filter(|(done, _)| *done).count(),
            next: next
                .map(|index| {
                    Ok::<_, crate::library::Error>(GroupNext {
                        work: id(order[index].clone())?,
                        position: index + 1,
                        read_at: states[index].map(|(_, at)| at),
                    })
                })
                .transpose()?,
        })
    }

    /// 読み終えたあとに選ぶ候補。読む順のないコレクション・同じ作者・似たタグのまとまりごとに、
    /// それぞれ `NEXT_READS_LIMIT` 件まで返す。候補のないまとまりは返さない。
    ///
    /// 同じ作品は一度だけ出す。読む順のある並びの作品（`work_neighbors` が案内する）と、`user` が
    /// 読み終えた作品は入れない。作者とタグのまとまりは、共通するタグの近さで並べる。棚に少ない
    /// タグほど重く数えるので、どの作品にも付くタグだけの一致は上に来ない。
    ///
    /// 作者とタグのまとまりでは、一つのシリーズから一件だけ出し、読み終えていない最初の話にする。
    /// 続き物の各話はタグがそろうので、そのまま近い順に並べると同じシリーズで埋まる。
    pub fn next_reads(&self, work: LibraryId, user: LibraryId) -> Result<Vec<NextReads>> {
        let conn = self.reader()?;
        let current = work.as_bytes().as_slice();
        let snapshot = Self::listed_snapshot(&conn, current)?;
        let mut offers = Offers {
            conn: &conn,
            used: conn
                .prepare_cached(
                    "SELECT work_id FROM reading_positions WHERE user_id=?1 AND finished=1",
                )?
                .query_map([user.as_bytes().as_slice()], |r| r.get(0))?
                .collect::<std::result::Result<_, _>>()?,
            series: HashSet::new(),
        };
        offers.used.insert(current.to_vec());
        for order in Self::reading_orders(&conn, current, &snapshot)? {
            offers.used.extend(order.works);
        }
        let closeness = TagCloseness::of(&conn, &snapshot)?;

        let mut found = Vec::new();
        let mut push = |kind, collection, title: String, picked: Vec<Vec<u8>>| -> Result<()> {
            if picked.is_empty() {
                return Ok(());
            }
            let works = picked
                .iter()
                .map(|work| {
                    let card = Self::card_of(&conn, self.id, work)?;
                    let shared_tags = closeness.shared(&card.tags);
                    Ok(NextRead { card, shared_tags })
                })
                .collect::<Result<_>>()?;
            found.push(NextReads {
                kind,
                collection,
                title,
                works,
            });
            Ok(())
        };

        let collections: Vec<(Vec<u8>, String)> = conn
            .prepare_cached("SELECT c.id,c.title FROM collection_members m JOIN collections c ON c.id=m.collection_id WHERE m.work_id=?1 AND c.ordered=0 ORDER BY c.title,c.id")?
            .query_map([current], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?;
        for (collection, title) in collections {
            let mut members = Self::collection_order(&conn, &collection)?;
            // いま読んだ作品の後ろから順に出し、終わりまで来たら先頭へ回る。
            if let Some(index) = members.iter().position(|member| member == current) {
                members.rotate_left(index);
            }
            // 人が選んで入れた作品なので、シリーズでまとめずそのまま出す。
            let picked = members
                .into_iter()
                .filter(|member| offers.used.insert(member.clone()))
                .take(NEXT_READS_LIMIT)
                .collect();
            push(
                NextReadsKind::Collection,
                Some(id(collection)?),
                title,
                picked,
            )?;
        }

        let author: Option<(Vec<u8>, String)> = conn
            .prepare_cached("SELECT person_id,display_name FROM snapshot_people WHERE snapshot_id=?1 AND role IN ('author','creator') ORDER BY person_id LIMIT 1")?
            .query_row([&snapshot], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        if let Some((person, name)) = author {
            // 近さが同じ作品は新しい順。
            let mut works: Vec<Vec<u8>> = conn
                .prepare_cached("SELECT p.work_id FROM snapshot_people s JOIN work_current_projection p ON p.snapshot_id=s.snapshot_id WHERE s.person_id=?1 GROUP BY p.work_id ORDER BY coalesce(p.published_at,p.saved_at) DESC,p.work_id")?
                .query_map([&person], |r| r.get(0))?
                .collect::<std::result::Result<_, _>>()?;
            works.sort_by(|a, b| closeness.score(b).total_cmp(&closeness.score(a)));
            let picked = offers.pick(works.iter(), None)?;
            offers.used.extend(works);
            push(NextReadsKind::Author, None, name, picked)?;
        }

        let mut similar: Vec<(&Vec<u8>, f64)> = closeness
            .scores
            .iter()
            .filter(|(work, score)| **score > 0.0 && !offers.used.contains(*work))
            .map(|(work, score)| (work, *score))
            .collect();
        similar.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(b.0)));
        let picked = offers.pick(
            similar.into_iter().map(|(work, _)| work),
            Some(SIMILAR_PER_AUTHOR),
        )?;
        push(NextReadsKind::Similar, None, String::new(), picked)?;
        Ok(found)
    }

    /// 一覧に出ている作品の、いまの写し。
    fn listed_snapshot(conn: &Connection, work: &[u8]) -> Result<Vec<u8>> {
        conn.prepare_cached("SELECT snapshot_id FROM work_current_projection WHERE work_id=?1")?
            .query_row([work], |r| r.get(0))
            .optional()?
            .ok_or(Error::ResourceUnavailable)
    }

    /// 作品が入っている、読む順のある並び。
    fn reading_orders(
        conn: &Connection,
        work: &[u8],
        snapshot: &[u8],
    ) -> Result<Vec<ReadingOrder>> {
        let mut found = Vec::new();
        let collections: Vec<(Vec<u8>, String)> = conn
            .prepare_cached("SELECT c.id,c.title FROM collection_members m JOIN collections c ON c.id=m.collection_id WHERE m.work_id=?1 AND c.ordered=1 ORDER BY c.title,c.id")?
            .query_map([work], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?;
        for (collection, title) in collections {
            let order = Self::collection_order(conn, &collection)?;
            found.push(ReadingOrder {
                kind: OrderKind::Collection,
                id: id(collection)?,
                title,
                works: order,
            });
        }
        let series: Vec<(Vec<u8>, String)> = conn
            .prepare_cached("SELECT series_id,title FROM snapshot_series WHERE snapshot_id=?1 ORDER BY series_id")?
            .query_map([snapshot], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<_, _>>()?;
        for (series, title) in series {
            let order = Self::series_order(conn, &series)?;
            found.push(ReadingOrder {
                kind: OrderKind::Series,
                id: id(series)?,
                title,
                works: order,
            });
        }
        Ok(found)
    }

    /// シリーズの、棚にある作品を読む順に返す。
    fn series_order(conn: &Connection, series: &[u8]) -> Result<Vec<Vec<u8>>> {
        Ok(conn
            .prepare_cached("SELECT p.work_id FROM snapshot_series s JOIN revision_snapshots v ON v.id=s.snapshot_id JOIN work_current_projection p ON p.work_id=v.entity_id AND p.snapshot_id=s.snapshot_id WHERE s.series_id=?1 ORDER BY s.position IS NULL,s.position,coalesce(p.published_at,p.saved_at),p.work_id")?
            .query_map([series], |r| r.get(0))?
            .collect::<std::result::Result<_, _>>()?)
    }

    /// コレクションの、棚にある作品を並べた順に返す。
    fn collection_order(conn: &Connection, collection: &[u8]) -> Result<Vec<Vec<u8>>> {
        Ok(conn
            .prepare_cached("SELECT m.work_id FROM collection_members m JOIN work_current_projection p ON p.work_id=m.work_id WHERE m.collection_id=?1 ORDER BY m.position,m.work_id")?
            .query_map([collection], |r| r.get(0))?
            .collect::<std::result::Result<_, _>>()?)
    }

    /// 取得元の ID から、棚の作品・作者・シリーズの ID を引く。作者やシリーズで絞るときに使う。
    pub fn entity_by_key(
        &self,
        kind: super::EntityKind,
        provider: &str,
        key: &str,
    ) -> Result<Option<LibraryId>> {
        let conn = self.reader()?;
        let found = conn
            .prepare_cached(
                "SELECT entity_id FROM external_identities WHERE provider=?1 AND kind=?2 AND external_key=?3",
            )?
            .query_row(params![provider, kind.name(), key], |r| r.get::<_, Vec<u8>>(0))
            .optional()?;
        found.map(id).transpose()
    }

    /// 保存フォルダーの再取り込みから見た作品の状態。
    pub fn reimport_state(&self, provider: &str, key: &str) -> Result<ReimportState> {
        let conn = self.reader()?;
        let found: Option<(Vec<u8>, Option<Vec<u8>>, bool)> = conn
            .query_row(
                "SELECT x.entity_id,
                        (SELECT snapshot_id FROM entity_current c WHERE c.entity_id=x.entity_id),
                        EXISTS(SELECT 1 FROM library_items l WHERE l.work_id=x.entity_id)
                 FROM external_identities x WHERE x.provider=?1 AND x.kind='work' AND x.external_key=?2",
                params![provider, key],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((entity, saved, listed)) = found else {
            return Ok(ReimportState::NeverSaved);
        };
        let Some(snapshot) = saved else {
            return Ok(ReimportState::NeverSaved);
        };
        if !listed {
            return Ok(ReimportState::Removed);
        }
        let mut statement = conn.prepare(
            "SELECT a.route,i.file_id,a.id FROM acquisition_attempts a
             LEFT JOIN acquisition_inputs i ON i.attempt_id=a.id AND i.role='raw_part' AND i.slot=?2
             WHERE a.entity_id=?1 AND a.state='complete' ORDER BY a.epoch",
        )?;
        let mut rows = statement.query(params![entity, REIMPORT_INPUT])?;
        let mut acquisitions = Vec::new();
        let mut last_acquisition = None;
        while let Some(row) = rows.next()? {
            let route: String = row.get(0)?;
            let input: Option<Vec<u8>> = row.get(1)?;
            last_acquisition = Some(id(row.get(2)?)?);
            let fingerprint = match (route.as_str(), input) {
                ("reimport", Some(input)) => {
                    Some(super::Fingerprint(input.try_into().map_err(|_| {
                        Error::Integrity("取得の入力の指紋が不正です".into())
                    })?))
                }
                _ => None,
            };
            acquisitions.push(fingerprint);
        }
        Ok(ReimportState::OnShelf {
            snapshot: id(snapshot)?,
            last_acquisition,
            acquisitions,
        })
    }

    /// 棚の一覧を一ページ返す。続きは `next` を `after` に渡す。
    pub fn list_works(&self, query: &WorkListQuery) -> Result<WorkListPage> {
        let conn = self.reader()?;
        Self::list_works_from_conn(&conn, self.id, query, None)
    }

    /// 本文の検索に一致した作品の一覧。絞り込み・並べ替え・続きのページは `list_works` と同じで、
    /// 並べ替えに関連度（`WorkSort::Relevance`）も使える。一致は検索の側が索引から引いて渡す。
    pub fn list_works_matching(
        &self,
        query: &WorkListQuery,
        matches: &TextMatches,
    ) -> Result<WorkListPage> {
        let conn = self.reader()?;
        Self::list_works_from_conn(&conn, self.id, query, Some(matches))
    }

    fn list_works_from_conn(
        conn: &Connection,
        owner: LibraryId,
        query: &WorkListQuery,
        matches: Option<&TextMatches>,
    ) -> Result<WorkListPage> {
        let limit = query.limit.clamp(1, PAGE_LIMIT);
        let reach = TagReach::measure(conn, &query.filter)?;
        let page = PageSql::new(query, owner, limit, &reach, matches)?;
        let total = if query.count {
            let count: i64 = conn.prepare_cached(&page.count)?.query_row(
                rusqlite::params_from_iter(
                    page.values[..page.filter_values].iter().map(|v| v.as_ref()),
                ),
                |r| r.get(0),
            )?;
            Some(size(count)?)
        } else {
            None
        };
        let values = page.values;
        let sql = page.page;
        let mut statement = conn.prepare_cached(&sql)?;
        let rows = statement
            .query_map(
                rusqlite::params_from_iter(values.iter().map(|v| v.as_ref())),
                |r| {
                    Ok((
                        read_row(r)?,
                        r.get::<_, rusqlite::types::Value>(VALUE_COLUMN)?,
                    ))
                },
            )?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        drop(statement);
        let more = rows.len() > limit;
        let mut items = Vec::with_capacity(limit.min(rows.len()));
        let mut next = None;
        for (row, value) in rows.into_iter().take(limit) {
            let value = match value {
                rusqlite::types::Value::Integer(n) => SortValue::Number(n),
                rusqlite::types::Value::Text(s) => SortValue::Text(s),
                // 関連度。非負なのでビット列の順が値の順になる。
                rusqlite::types::Value::Real(score) => SortValue::Number(score.to_bits() as i64),
                _ => return Err(Error::Integrity("一覧の並べ替えの鍵が不正です".into())),
            };
            let card = Self::work_card_from_conn(conn, owner, card(row)?)?;
            next = Some(WorkCursor {
                value,
                work: card.id,
            });
            items.push(card);
        }
        if !more {
            next = None;
        }
        Ok(WorkListPage { items, next, total })
    }

    /// カードに出す、一覧の表に持たない値（抜粋・タグ・表紙・シリーズ・作者の ID とアイコン）を、
    /// ページの行だけ引く。
    fn work_card_from_conn(
        conn: &Connection,
        owner: LibraryId,
        mut card: WorkCard,
    ) -> Result<WorkCard> {
        let work = card.id.as_bytes().to_vec();
        let snapshot = card.snapshot_id.as_bytes().to_vec();
        let (excerpt, author_key): (Option<String>, Option<String>) = conn
            .prepare_cached("SELECT CAST(coalesce(json_extract(metadata_json,'$.caption'),json_extract(metadata_json,'$.excerpt')) AS TEXT),
                CAST(json_extract(metadata_json,'$.author_key') AS TEXT) FROM revision_snapshots WHERE id=?1")?
            .query_row([&snapshot], |r| Ok((r.get(0)?, r.get(1)?)))?;
        card.excerpt = excerpt;
        card.author_key = author_key.filter(|key| !key.is_empty() && key != "0");
        // 作者の今の版のアイコン。作者の一覧と同じ引き方（`media(…, "icon")`）。
        card.author_icon = conn
            .prepare_cached("SELECT r.file_id FROM snapshot_people p JOIN entity_current c ON c.entity_id=p.person_id
                JOIN snapshot_media m ON m.snapshot_id=c.snapshot_id JOIN media_renditions r ON r.id=m.rendition_id
                WHERE p.snapshot_id=?1 AND m.role='icon' ORDER BY p.role<>'author',p.person_id,m.slot LIMIT 1")?
            .query_row([&snapshot], |r| r.get::<_, Vec<u8>>(0))
            .optional()?
            .map(|bytes| {
                bytes
                    .try_into()
                    .map(Fingerprint)
                    .map_err(|_| Error::Integrity("作者のアイコンのハッシュが不正です".into()))
            })
            .transpose()?;
        let mut tags: Vec<String> = conn
            .prepare_cached("SELECT t.name FROM snapshot_tags st JOIN tags t ON t.id=st.tag_id WHERE st.snapshot_id=?1
                UNION SELECT u.name FROM work_user_tags wt JOIN user_tags u ON u.user_id=wt.user_id AND u.id=wt.tag_id WHERE wt.work_id=?2 AND wt.user_id=?3
                ORDER BY 1")?
            .query_map(params![snapshot, work, owner.as_bytes().as_slice()], |r| r.get(0))?
            .collect::<std::result::Result<_, _>>()?;
        tags.dedup();
        card.tags = tags;
        card.cover = Self::snapshot_cover(conn, &snapshot)?;
        if let Some((title, position)) = conn
            .prepare_cached("SELECT title,position FROM snapshot_series WHERE snapshot_id=?1 ORDER BY series_id LIMIT 1")?
            .query_row([&snapshot], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?
        {
            card.series_title = Some(title);
            card.series_position = position;
        }
        card.reading = conn
            .prepare_cached(&format!(
                "SELECT finished,{PART_READ_SQL} FROM reading_positions WHERE work_id=?1 AND user_id=?2"
            ))?
            .query_row(params![work, owner.as_bytes().as_slice()], |r| {
                Ok((r.get::<_, bool>(0)?, r.get::<_, bool>(1)?))
            })
            .optional()?
            .and_then(|state| match state {
                (true, _) => Some(ReadingMark::Finished),
                (false, true) => Some(ReadingMark::Reading),
                (false, false) => None,
            });
        Ok(card)
    }

    fn snapshot_cover(conn: &Connection, snapshot: &[u8]) -> Result<Option<Fingerprint>> {
        conn
            .prepare_cached("SELECT r.file_id FROM snapshot_media m JOIN media_renditions r ON r.id=m.rendition_id WHERE m.snapshot_id=?1 AND m.role='cover' ORDER BY m.slot LIMIT 1")?
            .query_row([snapshot], |r| r.get::<_, Vec<u8>>(0))
            .optional()?
            .map(|bytes| {
                bytes
                    .try_into()
                    .map(Fingerprint)
                    .map_err(|_| Error::Integrity("表紙のハッシュが不正です".into()))
            })
            .transpose()
    }
}

#[cfg(test)]
#[path = "work_list_tests.rs"]
mod tests;

/// 再取り込みが取得の入力として記録する、保存フォルダーの一つの版の応答の受信記録の名前。
pub const REIMPORT_INPUT: &str = "work-save-input";

/// 保存フォルダーの再取り込みから見た作品の状態。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReimportState {
    /// 版が一つも無い（取得元の一覧や関係から識別だけが先にできた作品も含む）。
    NeverSaved,
    /// 版はあるが、棚から外した。
    Removed,
    /// 棚にある。確定した取得を古い順に並べ、再取り込みの取得にはその入力の指紋を添える
    /// （ほかの取得は `None`）。
    OnShelf {
        snapshot: LibraryId,
        last_acquisition: Option<LibraryId>,
        acquisitions: Vec<Option<super::Fingerprint>>,
    },
}
