/** 既知の取得元。plugin が名前付きの取得元を足すこともできる。 */
export type SourceKind = "pixiv" | "fanbox" | (string & {});

/** 利用者の読書の状態。 */
export type ReadingMark = "reading" | "finished";

/**
 * 一覧のカードが読む作品の形。`id` は棚の作品の ID（UUID の文字列。プレビューの見本では
 * "101" のような短い文字列）。表紙は `coverUrl` に URL で持つ。
 */
export interface ShelfEntry {
  id: string;
  source: SourceKind;
  sourceId: string;
  title: string;
  authorName: string;
  authorId: string;
  contentType: string;
  tags: string[];
  excerpt: string | null;
  coverUrl: string | null;
  assetCount: number;
  fileSizeBytes: number;
  savedAt: string;
  sourceCreatedAt: string | null;
  sourceUpdatedAt: string | null;
  currentVersion: number;
  watchUpdates: boolean;
  textLength: number;
  favorite: boolean;
  /** どこまで読んだか。まだ読んでいない作品は無し。 */
  reading?: ReadingMark | null;
  personId?: string | null;
  personName?: string | null;
  /** カードで作者名の横に出す、作者のアバター。 */
  personIconPath?: string | null;
  seriesId?: string | null;
  seriesTitle?: string | null;
  searchScore?: number | null;
  matchFields?: string[];
  scoreReasons?: ScoreReason[];
  matchHighlights?: SearchHighlight[];
  sortKey?: string | null;
  /** 以前の版だけが検索語を含むときの、一致した保存版。 */
  matchedVersion?: number | null;
  /** 一致した、それ以外の以前の保存版の数。 */
  historicalMatchCount?: number;
}

export interface ScoreReason {
  field: string;
  matchType: string;
  term: string;
  contribution: number;
  detail?: string | null;
}

export interface SearchHighlight {
  field: string;
  text: string;
  segments: SearchHighlightSegment[];
  sourceChunkId?: string | null;
  matchType?: string | null;
}

export interface SearchHighlightSegment {
  text: string;
  matched: boolean;
}

export interface AssetEntry {
  id: number;
  workId: number;
  assetType: string;
  filename: string;
  localPath: string;
  originalUrl: string | null;
  mimeType: string | null;
  fileSizeBytes: number;
}

interface DownloadVersion {
  id: number;
  workId: number;
  version: number;
  contentHash: string | null;
  textLength: number;
  jsonPath: string;
  originalJsonPath: string | null;
  assetCount: number;
  fileSizeBytes: number;
  createdAt: string;
  changeSummary: string | null;
  changeKind?: "source" | "repair";
}

export interface WorkEditRevision {
  id: number;
  workId: number;
  baseVersion: number;
  status: "draft" | "active" | "archived" | string;
  title: string | null;
  contentHash: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkBlock {
  id: number;
  editRevisionId: number;
  order: number;
  blockType: "paragraph" | "heading" | "image" | "separator" | string;
  text: string | null;
  assetId: number | null;
  attrsJson: string | null;
}

export interface WorkBlockInput {
  blockType: "paragraph" | "heading" | "image" | "separator" | string;
  text?: string | null;
  assetId?: number | null;
  attrsJson?: string | null;
}

export interface ReaderDocument {
  download: ShelfEntry;
  assets: AssetEntry[];
  versions: DownloadVersion[];
  html: string;
  plainText: string;
  isEdited: boolean;
  activeEditRevision: WorkEditRevision | null;
}

export interface ReaderMetadata {
  download: ShelfEntry;
  versions: DownloadVersion[];
  assetCount: number;
  isEdited: boolean;
  activeEditRevision: WorkEditRevision | null;
  /** まだ反映していない書きかけ。読書画面と EPUB には使われない。 */
  draftEditRevision?: WorkEditRevision | null;
  /** 下ろした編集版（新しい順に数件）。もう一度反映できる。 */
  archivedEditRevisions?: WorkEditRevision[];
}

export interface ReaderContentPage {
  page: number;
  pageCount: number;
  html: string;
  /** `includePlainText` を頼んだときだけ中身が入る。読書画面は使わない。 */
  plainText: string;
  totalPlainTextChars: number;
  /**
   * pixiv の原稿ページ（`[newpage]` 区切り）が、転送用の何ページ目から
   * 始まるか。長い原稿ページは転送のために割られるので、これが無いと
   * `[jump:5]` が 5 ページ目とは違う場所へ飛ぶ。
   */
  sourcePageStarts: number[];
}

/** 作品全体の見出し 1 つ。読書画面の目次が使う。 */
export interface ReaderOutlineEntry {
  page: number;
  /** そのページの中で何番目の見出しか（0 起点）。 */
  index: number;
  title: string;
}

export interface ReaderSearchHit {
  page: number;
  snippet: string;
  count: number;
}

export interface SearchIndexStatus {
  totalWorks: number;
  indexedWorks: number;
  pendingWorks: number;
  /** 全文索引だけの話。意味索引の遅れはここに出ない。 */
  isComplete: boolean;
  phase: string;
  semanticIndexedChunks: number;
  /** 意味索引が最新の版で覆えている作品数。断片数と違い、棚の何割かが分かる。 */
  semanticIndexedWorks: number;
  /** 意味索引がまだ追いついていない作品数。 */
  semanticPendingWorks: number;
  /** 作り直しと差分更新で共通の、保存される方針。 */
  semanticEnabled: boolean;
  semanticModelReady: boolean;
  embeddingProvider: string;
  gpuEnabled: boolean;
  throughputPerSec?: number | null;
}

export interface LibraryMaintenanceResult {
  compacted: boolean;
  beforeBytes: number;
  afterBytes: number;
  reclaimedBytes: number;
}

export interface SearchIndexOptimizationResult {
  optimized: boolean;
  beforeSegments: number;
  afterSegments: number;
  beforeBytes: number;
  afterBytes: number;
  reclaimedBytes: number;
  elapsedMs: number;
}

export interface EditorDocument {
  download: ShelfEntry;
  assets: AssetEntry[];
  activeRevision: WorkEditRevision | null;
  draftRevision: WorkEditRevision | null;
  baseVersion: number;
  blocks: WorkBlock[];
}

export interface ShelfStats {
  totalWorks: number;
  pixivCount: number;
  fanboxCount: number;
  totalAssets: number;
  totalSizeBytes: number;
}

export interface FacetCount {
  name: string;
  count: number;
  /** この facet 名をそのまま使う取得元。作者の候補にある。 */
  sources?: string[];
}

export interface EntityFacet {
  /** 棚から引いたもの。画像の欄はパスでなくファイルの識別子。 */
  shelf?: true;
  source: string;
  sourceKey: string;
  displayName: string;
  count: number;
  coverPath: string | null;
  description?: string | null;
  updatedAt?: string | null;
  latestSavedAt?: string | null;
  /** 配下の作品のうち、取得元でいちばん新しいものの時刻。 */
  latestSourceUpdatedAt?: string | null;
  sampleTitle?: string | null;
  iconPath?: string | null;
  bannerPath?: string | null;
  /** シリーズだけが持つ。null は「取得元にまだ聞いていない」。 */
  isConcluded?: boolean | null;
  /** 当てはまる作品の文字数の合計。 */
  totalTextLength?: number;
  /** 作者だけ。新しく公開した順の三作。 */
  recentWorks?: Array<Pick<ShelfEntry, "source" | "sourceId" | "title" | "authorName" | "coverUrl">>;
  /** シリーズだけ。最初の回の作者。 */
  authorName?: string | null;
  /** シリーズだけ。取得元にあって棚にない話の数。 */
  unsavedCount?: number;
}

/**
 * 作者・シリーズの一覧を並べる鍵。
 *
 * 作品の並べ替えとは別の語彙を持つ。束ねに文字数も容量も無く、代わりに
 * 「中にある作品を見て決まる」鍵がある。
 */
export type EntitySortBy =
  | "work_count"
  | "saved"
  | "published"
  | "updated"
  | "name"
  | "length"
  | "size"
  | "media"
  | "version";

/**
 * 一覧そのものにかける条件。
 *
 * 配下の作品にかける絞り込み（保存元・タグ・お気に入り）とは層が違う。
 * 追いかけているか、何作品以上あるか、完結しているか - どれも束ね自身の
 * 性質で、作品の側には無い。
 */
export interface EntityFacetScope {
  watch?: "watched" | "paused" | "unwatched" | null;
  minWorkCount?: number | null;
  /** シリーズだけに効く。null は指定なし。 */
  concluded?: boolean | null;
}

export interface FilterFacets {
  tags: FacetCount[];
  authors: FacetCount[];
  authorEntities: EntityFacet[];
  series: EntityFacet[];
  contentTypes: FacetCount[];
  assetTypes: FacetCount[];
}

export interface PersonEntry {
  id: number;
  source: string;
  sourceKey: string;
  displayName: string;
  iconPath: string | null;
  coverPath: string | null;
  description: string | null;
  linksJson: string | null;
  contentHash: string | null;
  currentVersion: number;
  lastCheckedAt: string | null;
  lastFetchedAt: string | null;
  createdAt: string;
  updatedAt: string;
  workCount: number | null;
  totalTextLength: number;
  latestSavedAt: string | null;
}

export interface SeriesEntry {
  id: number;
  source: string;
  sourceKey: string;
  title: string;
  description: string | null;
  coverPath: string | null;
  contentHash: string | null;
  currentVersion: number;
  lastCheckedAt: string | null;
  lastFetchedAt: string | null;
  createdAt: string;
  updatedAt: string;
  workCount: number | null;
  totalTextLength: number;
  latestSavedAt: string | null;
  /** 最初の回の作者。 */
  author: { name: string; source: string; sourceKey: string; iconPath: string | null } | null;
  /** 完結しているか。null は「取得元にまだ聞いていない」。 */
  isConcluded: boolean | null;
  /** 取得元で公開されている話数。手元の workCount と比べると取りこぼしが分かる。 */
  publishedContentCount: number | null;
}

export interface EntityVersion {
  id: number;
  entityType: string;
  source: string;
  sourceKey: string;
  version: number;
  contentHash: string | null;
  jsonPath: string;
  assetCount: number;
  fileSizeBytes: number;
  createdAt: string;
  changeSummary: string | null;
}

/** 見張る作者・シリーズと、その組の ID（UUID の文字列）。 */
export type WatchId = string;
/** 棚の作品の ID（UUID の文字列）。 */
export type WorkId = string;

export interface UpdateTarget {
  id: WatchId;
  watchGeneration?: number;
  targetType: "work" | "author" | "series" | string;
  source: string;
  sourceKey: string;
  displayName: string;
  enabled: boolean;
  lastCheckedAt: string | null;
  lastSeenSourceId: string | null;
  lastSeenSourceUpdatedAt: string | null;
  metadataJson: string | null;
  createdAt: string;
  updatedAt: string;
  /** この対象で最後に何か見つかった時刻。null は一度もない。 */
  lastHitAt?: string | null;
  /** 連続した失敗の回数。確認が 1 回成功すれば 0 に戻る。 */
  consecutiveErrors?: number;
  /** 入っている監視グループの名前。一覧の問い合わせだけが埋める。 */
  watchGroups?: string[];
  /** 一覧に出す顔。作者はプロフィール画像、シリーズは表紙。保存していなければ空。 */
  iconPath?: string | null;
}

/** 利用者が作った監視グループ。監視対象を束ねて、その束だけを確認する。 */
export interface WatchGroup {
  id: WatchId;
  watchGeneration?: number;
  name: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  /** 中の監視対象（UpdateTarget.id）。 */
  targetIds: WatchId[];
}

export interface DashboardTrendPoint {
  bucket: string;
  count: number;
  pixivCount: number;
  fanboxCount: number;
  totalSizeBytes: number;
}

export interface SourceBreakdown {
  source: string;
  count: number;
  totalSizeBytes: number;
}

/** `shelf_dashboard` が返す集計。 */
export interface DashboardCounts {
  stats: ShelfStats;
  favoriteCount: number;
  watchedCount: number;
  updateTargetCount: number;
  indexedCount: number;
  pendingIndexCount: number;
  topTags: FacetCount[];
  topAuthors: FacetCount[];
  sourceBreakdown: SourceBreakdown[];
  monthlySaves: DashboardTrendPoint[];
}

type LibraryViewMode =
  | "gallery"
  | "compact"
  | "epubSelection"
  | "updateReview";

/** 作品の並べ方。棚の並べ方（`ShelfSort`）と同じ名前。 */
export type LibrarySortBy =
  | "saved"
  | "published"
  | "updated"
  | "title"
  | "author"
  | "length"
  | "size"
  | "media"
  | "version"
  | "series_order"
  /** 点数の順。本文の検索語があるときだけ意味を持ち、そのときの既定。ほかのキーでは、
   * backend が一致をその列で並べる。 */
  | "relevance";

export type LibraryWatchFilter = "watched" | "unwatched";

/** ライブラリのサイドバーで各棚の横に出す件数。 */
export interface LibraryShelfCounts {
  total: number;
  favorite: number;
  watched: number;
  /** 読書位置が記録されていて、ライブラリにまだある作品の数。 */
  reading: number;
  finished: number;
  /** 取り込んでいない改稿がある作品の数。 */
  revised: number;
}

export interface SavedSearchRecord {
  /** 検索の UUID の文字列。中身を解釈しない。 */
  id: string;
  name: string;
  query: string | null;
  paramsJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface SavedSearchInput {
  /** 新しい項目では省く。同じ名前を使うと、その項目を置き換える。 */
  id?: string | null;
  name: string;
  query?: string | null;
  paramsJson: string;
}
type LibraryTagFilterMode = "and" | "or";
type LibraryProjection = "libraryGallery" | "libraryCompact" | "bulk" | "entityFacet";
export type LibrarySearchMode = "smart" | "exact" | "semantic";
export type LibraryVersionScope = "current" | "all";
export type LibraryAssetFilter = "has_assets" | "no_assets" | "has_images" | "has_files" | "has_images_and_files";
export type LibrarySeriesFilter = "in_series" | "standalone";
/** 読書の状態。どの作品も一つに入る。 */
export type LibraryReadingState = ReadingMark | "unread";
export type LibraryRevisionFilter = "revised" | "first_version" | "pending_revision" | "saved_revisions";
export type LibraryAcquisitionFilter = "complete" | "attention" | "incomplete" | "unavailable" | "restricted" | "error" | "dismissed";
export type LibraryEditFilter = "edited" | "unedited";
export type LibraryCoverFilter = "has_cover" | "no_cover";
export type LibraryDateField = "saved" | "published" | "updated";

export type LibrarySortOrder = "asc" | "desc";

export interface SearchParams {
  text?: string | null;
  query?: string | null;
  source?: string | null;
  contentType?: string | null;
  sortBy?: LibrarySortBy | null;
  sortOrder?: LibrarySortOrder | null;
  limit?: number;
  cursor?: string | null;
  favorite?: boolean | null;
  tagsInclude?: string[] | null;
  tagsExclude?: string[] | null;
  tagFilterMode?: LibraryTagFilterMode | null;
  authorsInclude?: string[] | null;
  authorsExclude?: string[] | null;
  minCharCount?: number | null;
  maxCharCount?: number | null;
  minAssetCount?: number | null;
  maxAssetCount?: number | null;
  minFileSizeBytes?: number | null;
  maxFileSizeBytes?: number | null;
  assetFilter?: LibraryAssetFilter | null;
  seriesFilter?: LibrarySeriesFilter | null;
  revisionFilter?: LibraryRevisionFilter | null;
  acquisitionFilter?: LibraryAcquisitionFilter | null;
  editFilter?: LibraryEditFilter | null;
  coverFilter?: LibraryCoverFilter | null;
  dateField?: LibraryDateField | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  watchFilter?: LibraryWatchFilter | null;
  personSource?: string | null;
  personKey?: string | null;
  seriesSource?: string | null;
  seriesKey?: string | null;
  /** 読みかけの作品だけ（棚が読書位置から選ぶ）。 */
  readingState?: LibraryReadingState | null;
  /** 番号のページへ飛ぶ。関連度順は点数の cursor でたどり n ページ目がないので、無視される。 */
  offset?: number | null;
  viewMode?: LibraryViewMode;
  projection?: LibraryProjection | null;
  searchMode?: LibrarySearchMode | null;
  versionScope?: LibraryVersionScope | null;
}

export interface SearchResult {
  items: ShelfEntry[];
  nextCursor: string | null;
  totalEstimate: number | null;
  searchMeta: {
    engine: string;
    query: string | null;
    totalEstimate: number | null;
    indexComplete: boolean;
    explanations?: string[];
    exactEntity?: {
      kind: "author" | "series" | string;
      label: string;
      source?: string | null;
      sourceKey?: string | null;
      strict: boolean;
    } | null;
    semanticIndexComplete?: boolean | null;
    semanticModelReady?: boolean | null;
  };
  facetsVersion: number;
}

export interface SearchSuggestion {
  kind: "tag" | "author" | "series" | "title" | string;
  label: string;
  value: string;
  count?: number | null;
  exactMatch?: boolean;
  source?: string | null;
  sourceKey?: string | null;
}

export interface SearchSuggestResult {
  items: SearchSuggestion[];
}

export interface SearchRebuildProgress {
  jobId: string;
  /** アプリが起動時に自分で索引を追いつかせたときは "automatic"。 */
  origin?: "manual" | "automatic" | string;
  status: "running" | "completed" | "canceled" | "failed" | string;
  totalWorks: number;
  indexedWorks: number;
  pendingWorks: number;
  isComplete: boolean;
  phase?: string;
  /** この実行で処理した文書数。バーが追うのはこれで、batch の確定時にしか動かない
   * ライブラリ全体の件数ではない。 */
  processed?: number;
  processedTotal?: number;
  failed?: number;
  embeddingProvider?: string;
  gpuEnabled?: boolean;
  throughputPerSec?: number | null;
  etaSeconds?: number | null;
  error?: string;
}
