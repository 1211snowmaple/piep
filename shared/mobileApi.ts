// 生成物。手で直さない。
// 元は crates/piep-mobile-api/src/ の lib.rs と search.rs。直すときはそちらを直して、
// `cargo run --manifest-path tools/api-types/Cargo.toml -- --repo .` で生成し直す。

export interface MobileEntity {
  source: string;
  sourceKey: string;
  displayName: string;
  count: number;
  description: string | null;
  sampleTitle: string | null;
  hasCover: boolean;
  isConcluded: boolean | null;
  /** 新作を見張っているか。 */
  watching: boolean;
  /** シリーズの最初の回の作者。作者の行では無い。 */
  authorName: string | null;
  /** 棚にある作品の文字数の合計。 */
  textLength: number;
  /** 棚に最後に保存した時刻（ミリ秒）。 */
  latestSavedAt: number;
  /** 取得元にあって棚に無い話の数。シリーズだけ。分からない時は 0。 */
  unsavedCount: number;
}

export interface MobileEntityPage {
  items: MobileEntity[];
  nextOffset: number | null;
  total: number;
}

/** 作者の中のシリーズ一覧。続きは不透明なカーソルで辿る。 */
export interface MobileEntitySeriesPage {
  items: MobileEntity[];
  nextCursor: string | null;
  total: number;
}

export interface MobileFacet {
  name: string;
  count: number;
}

/** 作者・シリーズの画面を一度で描くための情報。保存先のパスは含めない。 */
export interface MobileEntityDetail {
  source: string;
  sourceKey: string;
  displayName: string;
  description: string | null;
  workCount: number;
  hasCover: boolean;
  hasBanner: boolean;
  isConcluded: boolean | null;
  publishedCount: number | null;
  links: string[];
  tags: MobileFacet[];
  seriesCount: number | null;
  /** 新作を見張っているか。 */
  watching: boolean;
  collections: MobileCollection[];
  /** どこまで読んだか。シリーズだけ。 */
  reading: MobileGroupReading | null;
}

/** 読む順のある並びを、どこまで読んだか。 */
export interface MobileGroupReading {
  /** 棚にある作品の数と、そのうち読み終えた数。 */
  total: number;
  finished: number;
  /** 続きを読む作品。全部読み終えていれば無い。 */
  next: MobileGroupNext | null;
}

export interface MobileGroupNext {
  work: MobileWork;
  /** 並びの中の順番。1 から。 */
  position: number;
  /** 読書中なら、最後に読んだ時刻（ミリ秒）。まだ開いていなければ無い。 */
  readAt: number | null;
}

export interface MobileCollection {
  id: string;
  name: string;
  description: string | null;
  collectionKind: string;
  memberCount: number;
  availableCount: number;
  /** 棚に保存してある回の文字数の合計。 */
  textLength: number;
  /** コレクションを最後に変えた時刻（ミリ秒）。 */
  updatedAt: number;
  coverMode: string;
  coverRevision: number;
  hasSingleCover: boolean;
  hasFileCover: boolean;
  coverTiles: MobileCollectionCoverTile[];
  position?: number;
}

export interface MobileCollectionCoverTile {
  source: string;
  sourceId: string;
  title: string;
  authorName: string;
  hasCover: boolean;
}

export interface MobilePerson {
  source: string;
  key: string;
  role: string;
  displayName: string;
}

export interface MobileSeriesMembership {
  source: string;
  key: string;
  title: string;
  contentOrder: number | null;
}

export interface MobilePage {
  page: number;
  pageCount: number;
  html: string;
  totalPlainTextChars: number;
  sourcePageStarts: number[];
}

/** 棚の作品の一件（棚の UUID で指す）。 */
export interface MobileWork {
  /** 作品の UUID。 */
  id: string;
  /** 今の保存版の UUID。版が変わると変わるので、表紙を取り直す目印になる。 */
  snapshotId: string;
  source: string;
  sourceId: string;
  title: string;
  authorName: string;
  /** 取得元の作者の ID。分からなければ空。 */
  authorId: string;
  contentType: string;
  tags: string[];
  excerpt: string | null;
  textLength: number;
  assetCount: number;
  hasCover: boolean;
  currentVersion: number;
  /** 反映中の編集があるか。 */
  edited: boolean;
  /** 反映中の編集の UUID。編集し直すと変わるので、読書位置と保存の印を分ける目印になる。 */
  editId: string | null;
  favorite: boolean;
  /** この利用者のお気に入りの更新世代（十進の文字列）。付け外しの `expected` に渡す。 */
  favoriteGeneration: string;
  /** 作品の改稿を見張っているか。 */
  watching: boolean;
  seriesTitle: string | null;
  seriesId: string | null;
  /** 公開日（ISO 8601）。 */
  sourceCreatedAt: string | null;
  /** 保存日（ISO 8601）。 */
  savedAt: string;
}

/** 棚の作品のお気に入りを付け外しする。`request_id` は端末が作る UUID で、送り直しても */
/** 一度だけ効く。`expected` は手元の更新世代（十進の文字列）。違えば 409 で今の値が返る。 */
export interface MobileFavoriteUpdate {
  requestId: string;
  expected: string;
  favorite: boolean;
}

/** 作品の更新の監視を付け外しする。`request_id` は端末が作る UUID で、送り直しても一度だけ効く。 */
export interface MobileWatchOrder {
  requestId: string;
  watching: boolean;
}

/** 作者・シリーズの新作の監視を付け外しする。 */
export interface MobileTargetWatchOrder {
  requestId: string;
  /** `author`（作者）・`series`（シリーズ）。 */
  kind: string;
  source: string;
  sourceKey: string;
  watching: boolean;
}

/** 監視の今の値。 */
export interface MobileWatch {
  watching: boolean;
}

/** 新しいコレクションを作る。`works` は棚の作品の UUID で、渡した順に入る。 */
export interface MobileCollectionOrder {
  requestId: string;
  title: string;
  works: string[];
}

/** コレクションに作品を足す・外す。もう入っている作品と、入っていない作品は飛ばす。 */
export interface MobileCollectionWorks {
  requestId: string;
  add: string[];
  remove: string[];
}

/** 作った（変えた）コレクションの UUID。 */
export interface MobileCreatedCollection {
  id: string;
}

/** お気に入りの今の値と更新世代（十進の文字列）。 */
export interface MobileFavorite {
  favorite: boolean;
  generation: string;
}

/** 棚の読書位置の場所。`viewKind` は `snapshot`（版の写し）か `edit`（編集）で、 */
/** `viewId` はその UUID。`page` は携帯に渡す本文と同じ区切りで数えた 0 からの番号、 */
/** `ratioPpm` はそのページ内のスクロールの割合（百万分率）。 */
export interface MobileReadingLocation {
  viewKind: string;
  viewId: string;
  page: number;
  ratioPpm: number;
  /** 画面の上端にあった行。あれば割合より先に使う（画面の大きさが違っても同じ行になる）。 */
  line?: MobileReadingLine;
}

/** ページの中の行。本文の目印（改行や段落や絵）を数えた `mark` 番目の後ろ（0 は最初の目印より前）で、 */
/** 次の目印までを `partPpm`（百万分率）だけ進んだ所（前半は目印そのもの、後半はその後の文）。 */
export interface MobileReadingLine {
  mark: number;
  partPpm: number;
}

/** 棚の作品の読書位置（認証した利用者のもの）。`location` が空なのは、消した位置か、 */
/** ページで表せない位置。`mine` はこの端末が書いた位置か。`updatedAt` は棚が受けた時刻 */
/** （ミリ秒）。`generation` は更新世代（十進の文字列。まだ位置が無ければ "0"）。 */
export interface MobileReading {
  work: string;
  location: MobileReadingLocation | null;
  finished: boolean;
  mine: boolean;
  updatedAt: number | null;
  generation: string;
}

/** 読書位置の一覧の一ページ。初めは `cursor` を空で頼み、返った `cursor` を次へ渡す。 */
/** `more` なら続きがある。続きが無くなったあとも、同じ `cursor` で変わった分だけを受け取れる。 */
export interface MobileReadingPage {
  items: MobileReading[];
  cursor: string;
  more: boolean;
}

/** 棚の作品の読書位置を書く。`request_id` は端末が作る UUID で、送り直しても一度だけ */
/** 効く。`expected` は手元の更新世代（十進の文字列）。違えば 409 で今の位置が返る。 */
export interface MobileReadingUpdate {
  requestId: string;
  expected: string;
  location: MobileReadingLocation;
  finished: boolean;
}

/** 棚の一覧の一ページ。続きは `next_cursor` を変えずに次の要求へ渡す。 */
export interface MobileWorkPage {
  items: MobileWork[];
  nextCursor: string | null;
  totalEstimate: number | null;
  indexComplete: boolean;
}

/** 棚の作品の保存した版の一つ。 */
export interface MobileVersion {
  /** その版の写しの ID。以前の版を読むときはこの写しの本を引く。 */
  snapshotId: string;
  version: number;
  textLength: number | null;
  /** 保存日（ISO 8601）。 */
  savedAt: string;
}

/** 棚の作品の画面。`work.excerpt` は取得元の説明。 */
export interface MobileWorkDetail {
  work: MobileWork;
  people: MobilePerson[];
  series: MobileSeriesMembership[];
  /** 古い順。 */
  versions: MobileVersion[];
  /** 反映中の編集の基準の版。編集がなければ空。 */
  editBaseVersion: number | null;
  /** 今の版の画像のうち、保存できていない数。 */
  missingImages: number;
  /** 要確認の理由：`incomplete`・`unavailable`・`restricted`・`error`・`other`。要確認でなければ空。 */
  hold: string | null;
  /** デスクトップ版で作った覚え書き。 */
  notes: MobileWorkNote[];
}

/** AI が作った覚え書き。携帯では読むだけ。 */
export interface MobileWorkNote {
  /** `synopsis`（この作品のあらすじ）か `recap`（前の話のあらすじ）。 */
  kind: string;
  text: string;
  /** 作った時刻（ISO 8601）。 */
  createdAt: string;
}

/** 保存した一つの版の中身。版どうしを比べる画面が読む。 */
export interface MobileRevision {
  /** 保存していなければ空。空の本文を保存した版は空の文字列。 */
  text: string | null;
  metadata: MobileRevisionMetadata;
}

/** 版に記録した作品情報。空は、その版に記録が無いこと。 */
export interface MobileRevisionMetadata {
  title: string | null;
  caption: string | null;
  author: string | null;
  series: string | null;
  bodyStructure: string | null;
  tags: string[] | null;
  publishedAt: string | null;
  updatedAt: string | null;
  /** 画像・添付の記録がそろっていないと false。 */
  assetsKnown: boolean;
  assets: MobileRevisionAsset[];
}

/** 版の画像・添付の一つ。取得元の URL は渡さず、同じかどうかだけを比べられる印にする。 */
export interface MobileRevisionAsset {
  key: string;
  kind: string;
  label: string;
  source: string;
  available: boolean | null;
  contentHash: string | null;
}

/** 棚の検索欄の候補の一件。作者・シリーズは */
/** `source`・`source_key` が取得元と ID、題は `value` が取得元の ID で `source_key` が棚の */
/** 作品の ID、タグは `value` がタグ。 */
export interface MobileSearchSuggestion {
  kind: string;
  label: string;
  value: string;
  count: number | null;
  exactMatch: boolean;
  source: string | null;
  sourceKey: string | null;
}

/** 棚の検索欄の候補の一覧。 */
export interface MobileSearchSuggestions {
  items: MobileSearchSuggestion[];
}

/** 棚のコレクションの一回。棚に無い（未保存の）回は `work` が空で、入れた時の題と作者。 */
export interface MobileCollectionMember {
  title: string;
  authorName: string;
  position: number;
  work: MobileWork | null;
}

/** 読む順のある並び（シリーズか、読む順ありのコレクション）の中での位置と、前後の作品。 */
export interface MobileReadingOrder {
  title: string;
  /** 1 から。棚にある作品だけで数える。 */
  position: number;
  total: number;
  previous: MobileWork | null;
  next: MobileWork | null;
}

/** 次に読む作品の候補の、一つのまとまり。 */
export interface MobileNextReads {
  /** `collection`（読む順のないコレクション）・`author`（同じ作者）・`similar`（似たタグの、ほかの作者）。 */
  kind: string;
  /** コレクションの棚の ID。ほかのまとまりにはない。 */
  collection: string | null;
  /** コレクションか作者の名前。似たタグのまとまりは空。 */
  title: string;
  works: MobileNextRead[];
}

/** 次に読む作品の候補の一件。 */
export interface MobileNextRead {
  work: MobileWork;
  /** いま読んだ作品と共通する、棚で珍しいタグ。 */
  sharedTags: string[];
}

/** 棚のコレクションの一覧の一ページ。 */
export interface MobileCollectionPage {
  items: MobileCollection[];
  nextCursor: string | null;
}

/** 棚のコレクションの画面。`id` は棚の UUID、表紙は `cover_mode` の枠ごとに */
/** `/collections/{id}/cover/{single|file|tile-N}` から引く。 */
export interface MobileCollectionDetail extends MobileCollection {
  members: MobileCollectionMember[];
  nextCursor: string | null;
  /** どこまで読んだか。順序付きのコレクションの、初めのページだけ。 */
  reading: MobileGroupReading | null;
}

/** 作品の保存をサーバーに頼む。`request_id` は送り直しでも変えない。 */
export interface MobileSaveOrder {
  requestId: string;
  url: string;
  /** 一覧で見えていた題。保存できるまで、依頼の一覧に出す。 */
  title: string | null;
}

/** 一つの取得元の作品 ID の並び。棚にあるかを照らす要求と、あったものだけを返す応答の両方に使う。 */
export interface MobileWorkKeys {
  source: string;
  ids: string[];
}

/** 受け付けた保存の依頼。時刻は UNIX 時刻のミリ秒。 */
export interface MobileSaveRequest {
  requestId: string;
  source: string;
  sourceId: string;
  /** `accepted`（受付済み）・`saving`（保存中）・`saved`（保存済み）・`attention`（要対応）。 */
  status: string;
  /** `saved` では `incomplete`（一部の画像などが欠けた）だけ。`attention` では `auth_required`・`restricted`・`missing`・`source_busy`・`failed`。 */
  reason: string | null;
  /** 保存した作品の題。保存できるまでは、頼んだときの題。 */
  title: string | null;
  createdAt: number;
  updatedAt: number;
}

/** この端末の保存の依頼。新しい順。 */
export interface MobileSaveRequests {
  /** この端末から頼めるか。 */
  allowed: boolean;
  items: MobileSaveRequest[];
}

/** この端末の依頼を取り下げる。待っている依頼は始めず、済んだ依頼は一覧から消す。保存している最中の依頼は残る。 */
export interface MobileSaveWithdrawal {
  requestIds: string[];
}

/** EPUB の書き出しをサーバーに頼む。`request_id` は端末で作り、送り直しても同じ物を使う。 */
export interface MobileEpubOrder {
  requestId: string;
  /** `work`（作品）・`collection`（コレクションを一冊に）。 */
  kind: string;
  targetId: string;
  /** `EPUB_TEMPLATES` のどれか。 */
  template: string;
  /** `vertical`・`horizontal`。空はテンプレートに従う。 */
  writingMode: string | null;
  shrinkImages: boolean;
}

/** サーバーに頼んだ EPUB。時刻は UNIX 時刻のミリ秒。 */
export interface MobileEpub {
  requestId: string;
  kind: string;
  targetId: string;
  title: string;
  template: string;
  writingMode: string | null;
  shrinkImages: boolean;
  /** `waiting`（待機中）・`building`（作成中）・`ready`（受け取れる）・`failed`（失敗）・`expired`（期限切れ）。 */
  status: string;
  /** 読み込んだ作品の数と、全部の数。 */
  done: number;
  total: number;
  /** 本文が無く、入れられなかった作品の数。 */
  missing: number;
  /** 入れられなかった画像の数。 */
  skippedImages: number;
  /** 受け取るときの名前。 */
  fileName: string | null;
  size: number;
  createdAt: number;
  /** 受け取れる期限。 */
  readyUntil: number | null;
}

/** 新作と改稿の確認をサーバーに始めさせる。見つけた分はサーバーが保存する。 */
export interface MobileUpdateOrder {
  /** 保存した作品の改稿は見ずに、監視している作者とシリーズの新作だけを確かめる。 */
  newWorksOnly: boolean;
  /** 確かめる相手を一つに絞る。監視していなくてもよい。 */
  target?: MobileUpdateTarget;
}

/** 棚にある作者かシリーズ。 */
export interface MobileUpdateTarget {
  /** `author` か `series`。 */
  kind: string;
  source: string;
  sourceKey: string;
}

/** 取得元ひとつの自動保存の間隔と上限。 */
export interface MobileUpdatePlan {
  source: string;
  /** 新作を確かめる間隔（時間）。0 なら確かめない。 */
  newWorksHours: number;
  /** 改稿の確認が監視対象を一周する日数。0 なら確かめない。 */
  revisionDays: number;
  /** 一日に保存する作品の上限。 */
  dailySaves: number;
}

/** 自動保存の設定を変える。無い取得元はそのまま残す。 */
export interface MobileUpdateSettings {
  enabled: boolean;
  plans: MobileUpdatePlan[];
}

/** 取得元ひとつの自動保存の設定と、今日の数・次に始めるころ（UNIX 時刻のミリ秒）。 */
export interface MobileUpdateSchedule {
  plan: MobileUpdatePlan;
  savedToday: number;
  nextNewWorks: number | null;
  nextRevisions: number | null;
}

/** サーバーの新作・改稿の確認の様子。 */
export interface MobileUpdateCheck {
  /** この端末から始められるか。作品の保存と同じ許可。 */
  allowed: boolean;
  /** サーバーが接続を預かっている取得元。無ければ確かめられない。 */
  sources: string[];
  /** 頼んだ確認か定期の確認が、待っているか動いている。 */
  checking: boolean;
  /** 予定の確認を次に始めるころ（UNIX 時刻のミリ秒）。予定が無ければ無い。 */
  next: number | null;
  /** 自動保存を入れているか。 */
  enabled: boolean;
  /** 接続を預かっている取得元ごとの設定。 */
  schedules: MobileUpdateSchedule[];
  /** いちばん新しく始めた確認。 */
  last: MobileUpdateRun | null;
}

export interface MobileUpdateRun {
  /** UNIX 時刻のミリ秒。 */
  startedAt: number;
  /** 始めた順に並ぶ。定期の確認では、同じ取得元の新作と改稿が別々に入る。 */
  runs: MobileUpdateSource[];
}

export interface MobileUpdateSource {
  source: string;
  /** 新作だけを確かめたか。`false` なら改稿も確かめた。 */
  newWorksOnly: boolean;
  /** 相手を一つに絞って頼まれた確認の、その名前。 */
  target: string | null;
  /** 仕事の状態。確かめる相手が無かったときと、棚が入れ替わって記録が無いときは無い。 */
  status: string | null;
  processed: number;
  totals: number;
  saved: number;
  errors: number;
  held: number;
}

/** 端末あての知らせ。文はサーバーが書き、携帯は種類ごとに出し方だけを決める。 */
/** 知らない種類と画面も受け取れるので、サーバーに種類を足しても携帯を先に直さなくてよい。 */
export interface MobileNotice {
  /** サーバーの中で増えていく番号。 */
  id: number;
  /** `saves`（頼んだ保存）・`works`（新しい作品）・`checks`（確認の問題）。 */
  topic: string;
  title: string;
  text: string;
  /** 押したときに開く画面。`work`（`source` と `sourceId` の作品）・`library`・`saves`・`updates`。 */
  page: string;
  source: string | null;
  sourceId: string | null;
  /** 出来事の時刻（UNIX 時刻のミリ秒）。頼んだ保存は依頼の `updatedAt`、確認は `startedAt` と同じ。 */
  at: number;
}

/** 前に受け取った所より後の知らせ。古い順。 */
export interface MobileNotices {
  items: MobileNotice[];
  /** 次に渡す位置。 */
  cursor: number;
  /** この端末の頼んだ保存が、まだ終わっていない。早めに聞き直すとよい。 */
  waiting: boolean;
}

/** 作者・シリーズの一覧を絞る条件。一度に一つ。 */
export type MobileEntityFilter = "watching" | "pixiv" | "fanbox" | "ongoing" | "concluded";

/** 番号のページで飛べる先の上限。デスクトップの画面と同じ。 */
export const MAX_NUMBERED_OFFSET = 5000;

/** 作者・シリーズの識別子の文字数の上限。 */
export const MAX_KEY_CHARS = 200;

/** 検索条件で指定できる取得元。 */
export const SEARCH_SOURCES = ["pixiv", "fanbox"] as const;

/** 検索条件で指定できる作品の種類。画面でもこの順に並べる。 */
export const SEARCH_CONTENT_TYPES = ["novel", "article", "text", "image", "file"] as const;
