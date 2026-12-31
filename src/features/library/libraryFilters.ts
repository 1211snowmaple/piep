/**
 * ライブラリの絞り込みの型と、URL・保存した検索・画面の言葉との行き来。
 *
 * ライブラリの画面と、どこからでも開く検索の窓が同じ物を読む。
 */
import { acquisitionFilterName, parseAcquisitionFilter } from "@/lib/acquisition";
import { contentTypeLabel, formatNumber } from "@/lib/format";
import { dateFieldLabel } from "@shared/dateFields";
import { providerLabel } from "@shared/brand/providers";
import { SEARCH_SOURCES } from "@shared/mobileApi";
import { defaultSortOrderFor, parseCollectionSortBy, parseEntitySortBy, parseSortOrder, SEARCH_SORT_OPTIONS, sortKeys } from "@/features/library/sortOptions";
import type { CollectionSortBy } from "@/types/collections";
import type { EntitySortBy, LibraryAcquisitionFilter, LibraryAssetFilter, LibraryCoverFilter, LibraryDateField, LibraryEditFilter, LibraryReadingState, LibraryRevisionFilter, LibrarySeriesFilter, LibrarySortBy, LibrarySortOrder, LibraryVersionScope, LibraryWatchFilter, SavedSearchRecord } from "@/types/library";

export type LibraryTab = "works" | "people" | "series" | "collections";

export const READING_STATES = ["unread", "reading", "finished"] as const satisfies readonly LibraryReadingState[];
export const READING_STATE_LABEL: Record<LibraryReadingState, string> = { unread: "未読", reading: "読みかけ", finished: "読了" };
export const parseReadingState = (value: unknown): LibraryReadingState | null => READING_STATES.find((state) => state === value) ?? null;

export interface Filters {
  sources: string[];
  contentType: string | null;
  favorite: boolean;
  readingState: LibraryReadingState | null;
  excludeFavorite: boolean;
  watch: LibraryWatchFilter | null;
  authorsInclude: string[];
  authorsExclude: string[];
  tagsInclude: string[];
  tagsExclude: string[];
  tagMode: "and" | "or";
  minChars: number | string;
  maxChars: number | string;
  minAssets: number | string;
  maxAssets: number | string;
  minSizeMb: number | string;
  maxSizeMb: number | string;
  assetFilter: LibraryAssetFilter | null;
  seriesFilter: LibrarySeriesFilter | null;
  seriesKey: string | null;
  seriesSource: string | null;
  seriesLabel: string;
  revisionFilter: LibraryRevisionFilter | null;
  acquisitionFilter: LibraryAcquisitionFilter | null;
  editFilter: LibraryEditFilter | null;
  coverFilter: LibraryCoverFilter | null;
  dateField: LibraryDateField;
  dateFrom: string;
  dateTo: string;
}

export const initialFilters: Filters = {
  sources: [], contentType: null, favorite: false, readingState: null, excludeFavorite: false, watch: null,
  authorsInclude: [], authorsExclude: [], tagsInclude: [], tagsExclude: [],
  tagMode: "and", minChars: "", maxChars: "", minAssets: "", maxAssets: "", minSizeMb: "", maxSizeMb: "", assetFilter: null, seriesFilter: null, seriesKey: null, seriesSource: null, seriesLabel: "",
  revisionFilter: null, acquisitionFilter: null, editFilter: null, coverFilter: null,
  dateField: "saved", dateFrom: "", dateTo: "",
};

export const sourceOptions = SEARCH_SOURCES.map((value) => ({ value, label: providerLabel(value) }));
export const sourceSearchKeywords: Record<string, string> = { pixiv: "ピクシブ", fanbox: "ファンボックス" };

/**
 * 一覧そのものにかける条件。
 *
 * 上の `Filters` は「配下の作品」にかかる。こちらは束ね自身の性質 - 追いかけて
 * いるか、何作品以上あるか、完結しているか。同じ引き出しに置くが、見出しで
 * 分ける。「監視中」が作品の話か作者の話か、読めなくなるため。
 */
export interface EntityScopeFilters {
  watch: "watched" | "paused" | "unwatched" | null;
  minWorkCount: number | "";
  /** シリーズだけ。null は指定なし。 */
  concluded: boolean | null;
}

export const initialEntityScope: EntityScopeFilters = { watch: null, minWorkCount: "", concluded: null };

export function parseEntityWatch(value: unknown): EntityScopeFilters["watch"] {
  return value === "watched" || value === "paused" || value === "unwatched" ? value : null;
}

export function readEntityScope(params: URLSearchParams): EntityScopeFilters {
  const concluded = params.get("edone");
  return {
    watch: parseEntityWatch(params.get("ewatch")),
    minWorkCount: numericParam(params.get("emin")),
    concluded: concluded === "1" ? true : concluded === "0" ? false : null,
  };
}

export function writeEntityScope(params: URLSearchParams, scope: EntityScopeFilters) {
  const single: [string, string | null][] = [
    ["ewatch", scope.watch],
    ["emin", scope.minWorkCount === "" || scope.minWorkCount <= 1 ? null : String(scope.minWorkCount)],
    ["edone", scope.concluded === null ? null : scope.concluded ? "1" : "0"],
  ];
  for (const [key, value] of single) { if (value) params.set(key, value); else params.delete(key); }
}

export function entityScopeCount(scope: EntityScopeFilters): number {
  return Number(Boolean(scope.watch))
    + Number(scope.minWorkCount !== "" && scope.minWorkCount > 1)
    + Number(scope.concluded !== null);
}

export const MAX_SEARCH_LENGTH = 512;
/** 検索中だけ出す。検索中はこれが既定で、backend は列ではなく点数で並べる。 */
export const SORT_VALUES = sortKeys(SEARCH_SORT_OPTIONS);

export function parseLibraryTab(value: string | null): LibraryTab {
  return value === "people" || value === "series" || value === "collections" ? value : "works";
}

export function parseWatchFilter(value: unknown): LibraryWatchFilter | null {
  return value === "watched" || value === "unwatched" ? value : null;
}

export function normalizeEntityScope(value: unknown): EntityScopeFilters {
  if (!value || typeof value !== "object") return initialEntityScope;
  const candidate = value as Partial<EntityScopeFilters>;
  return {
    watch: parseEntityWatch(candidate.watch),
    minWorkCount: numericFilter(candidate.minWorkCount),
    concluded: typeof candidate.concluded === "boolean" ? candidate.concluded : null,
  };
}

export function parseAssetFilter(value: unknown): LibraryAssetFilter | null {
  return value === "has_assets" || value === "no_assets" || value === "has_images" || value === "has_files" || value === "has_images_and_files" ? value : null;
}

export function parseSeriesFilter(value: unknown): LibrarySeriesFilter | null {
  return value === "in_series" || value === "standalone" ? value : null;
}

export function parseRevisionFilter(value: unknown): LibraryRevisionFilter | null {
  if (value === "has_history") return "revised";
  return value === "revised" || value === "first_version" || value === "pending_revision" || value === "saved_revisions" ? value : null;
}

export function parseEditFilter(value: unknown): LibraryEditFilter | null {
  return value === "edited" || value === "unedited" ? value : null;
}

export function parseCoverFilter(value: unknown): LibraryCoverFilter | null {
  return value === "has_cover" || value === "no_cover" ? value : null;
}

export function parseDateField(value: unknown): LibraryDateField {
  return value === "published" || value === "updated" ? value : "saved";
}

export function dateFilter(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const [year, month, day] = value.split("-").map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth[month - 1] ? value : "";
}

export function parseSortBy(value: unknown): LibrarySortBy {
  return typeof value === "string" && SORT_VALUES.has(value as LibrarySortBy) ? value as LibrarySortBy : "saved";
}


/**
 * 関連度は検索中の既定で、それ以外では出さないので、既定の並び順は検索語の有無で決まる。
 * そのため検索欄を空にしたら、意味のない順位を要求せずに既定へ戻る必要がある。
 *
 * `preferred` は利用者が最後に選んだ順。アドレスに指定がないとき、組み込みの既定の代わりに
 * なるので、アプリを閉じても選択が残る。検索には適用しない。関連度順にすることが
 * 検索語を打つ目的だから。
 */
export function resolveSortBy(raw: string | null, hasQuery: boolean, preferred: LibrarySortBy = "saved"): LibrarySortBy {
  const parsed = typeof raw === "string" && SORT_VALUES.has(raw as LibrarySortBy) ? raw as LibrarySortBy : null;
  // 覚えていた値も信用しない。保存先は書き換えられるし、並び順の名前は版で変わる。
  const fallback = SORT_VALUES.has(preferred) && preferred !== "relevance" ? preferred : "saved";
  if (!hasQuery) return parsed && parsed !== "relevance" ? parsed : fallback;
  return parsed ?? "relevance";
}

export function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (result.length >= 200) break;
    if (typeof item !== "string") continue;
    const normalized = item.slice(0, 200).trim();
    if (normalized && !seen.has(normalized)) { seen.add(normalized); result.push(normalized); }
  }
  return result;
}

export function numericFilter(value: unknown): number | "" {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : "";
}

export function numericParam(value: string | null): number | "" {
  return numericFilter(value === null ? null : Number.parseInt(value, 10));
}

export function numericFilterOrNull(value: unknown): number | null {
  const normalized = numericFilter(value);
  return normalized === "" ? null : normalized;
}

export function decimalFilter(value: unknown): number | "" {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : "";
}

export function decimalParam(value: string | null): number | "" {
  if (value === null || value.trim() === "") return "";
  return decimalFilter(Number(value));
}

export function sizeMbToBytesOrNull(value: unknown): number | null {
  const sizeMb = decimalFilter(value);
  if (sizeMb === "") return null;
  const bytes = Math.round(sizeMb * 1024 * 1024);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

export function normalizeFilters(value: unknown): Filters {
  if (!value || typeof value !== "object") return initialFilters;
  const candidate = value as Partial<Filters>;
  const authorsInclude = stringList(candidate.authorsInclude);
  const includedAuthors = new Set(authorsInclude);
  const tagsInclude = stringList(candidate.tagsInclude);
  const included = new Set(tagsInclude);
  return {
    sources: stringList(candidate.sources).filter((source) => SEARCH_SOURCES.some((value) => value === source)),
    contentType: typeof candidate.contentType === "string" && candidate.contentType.trim() ? candidate.contentType.trim() : null,
    favorite: candidate.favorite === true,
    readingState: parseReadingState(candidate.readingState),
    excludeFavorite: candidate.favorite !== true && candidate.excludeFavorite === true,
    watch: parseWatchFilter(candidate.watch),
    authorsInclude,
    authorsExclude: stringList(candidate.authorsExclude).filter((author) => !includedAuthors.has(author)),
    tagsInclude,
    tagsExclude: stringList(candidate.tagsExclude).filter((tag) => !included.has(tag)),
    tagMode: candidate.tagMode === "or" ? "or" : "and",
    minChars: numericFilter(candidate.minChars),
    maxChars: numericFilter(candidate.maxChars),
    minAssets: numericFilter(candidate.minAssets),
    maxAssets: numericFilter(candidate.maxAssets),
    minSizeMb: decimalFilter(candidate.minSizeMb),
    maxSizeMb: decimalFilter(candidate.maxSizeMb),
    assetFilter: parseAssetFilter(candidate.assetFilter),
    seriesFilter: parseSeriesFilter(candidate.seriesFilter),
    seriesKey: typeof candidate.seriesKey === "string" && candidate.seriesKey.trim() ? candidate.seriesKey.trim().slice(0, 200) : null,
    seriesSource: candidate.seriesSource === "pixiv" || candidate.seriesSource === "fanbox" ? candidate.seriesSource : null,
    seriesLabel: typeof candidate.seriesLabel === "string" ? candidate.seriesLabel.slice(0, 500) : "",
    revisionFilter: parseRevisionFilter(candidate.revisionFilter),
    acquisitionFilter: parseAcquisitionFilter(candidate.acquisitionFilter),
    editFilter: parseEditFilter(candidate.editFilter),
    coverFilter: parseCoverFilter(candidate.coverFilter),
    dateField: parseDateField(candidate.dateField),
    dateFrom: dateFilter(candidate.dateFrom),
    dateTo: dateFilter(candidate.dateTo),
  };
}

/**
 * 条件はすべてアドレスに置く。
 *
 * 引き出しの条件は以前は部品の state だったので、作品を開くと unmount され、戻るボタンで
 * 戻ったライブラリは何を表示していたかを黙って忘れていた。絞り込んだライブラリへの
 * リンクが持つべきものでもあり、作者やシリーズの画面はすでにそうしている。
 * `favorite` と `watch` は、ホームのタイルが deep link に使う名前のままにする。
 */
export function readFilters(params: URLSearchParams): Filters {
  return normalizeFilters({
    sources: params.getAll("source"),
    contentType: params.get("type"),
    favorite: params.get("favorite") === "1",
    readingState: parseReadingState(params.get("shelf")),
    excludeFavorite: params.get("favorite") === "0",
    watch: parseWatchFilter(params.get("watch")),
    authorsInclude: params.getAll("author"),
    authorsExclude: params.getAll("notauthor"),
    tagsInclude: params.getAll("tag"),
    tagsExclude: params.getAll("nottag"),
    tagMode: params.get("tagmode") === "or" ? "or" : "and",
    minChars: numericParam(params.get("minchars")),
    maxChars: numericParam(params.get("maxchars")),
    minAssets: numericParam(params.get("minassets")),
    maxAssets: numericParam(params.get("maxassets")),
    minSizeMb: decimalParam(params.get("minsizemb")),
    maxSizeMb: decimalParam(params.get("maxsizemb")),
    assetFilter: params.get("assets"),
    seriesFilter: params.get("seriesmode"),
    seriesKey: params.get("serieskey"),
    seriesSource: params.get("seriessource"),
    seriesLabel: params.get("seriesname"),
    revisionFilter: params.get("revision") ?? (params.get("revised") === "1" ? "revised" : null),
    acquisitionFilter: params.get("acquisition"),
    editFilter: params.get("localedit"),
    coverFilter: params.get("cover"),
    dateField: params.get("datefield"),
    dateFrom: params.get("datefrom"),
    dateTo: params.get("dateto"),
  });
}

export function writeFilters(params: URLSearchParams, filters: Filters) {
  params.delete("revised");
  if (filters.readingState) params.set("shelf", filters.readingState); else params.delete("shelf");
  params.delete("source");
  filters.sources.forEach((source) => params.append("source", source));
  params.delete("author");
  filters.authorsInclude.forEach((author) => params.append("author", author));
  params.delete("notauthor");
  filters.authorsExclude.forEach((author) => params.append("notauthor", author));
  params.delete("tag");
  filters.tagsInclude.forEach((tag) => params.append("tag", tag));
  params.delete("nottag");
  filters.tagsExclude.forEach((tag) => params.append("nottag", tag));
  const single: [string, string | null][] = [
    ["type", filters.contentType],
    ["favorite", filters.favorite ? "1" : filters.excludeFavorite ? "0" : null],
    ["watch", filters.watch],
    ["tagmode", filters.tagMode === "or" ? "or" : null],
    ["minchars", filters.minChars === "" ? null : String(filters.minChars)],
    ["maxchars", filters.maxChars === "" ? null : String(filters.maxChars)],
    ["minassets", filters.minAssets === "" ? null : String(filters.minAssets)],
    ["maxassets", filters.maxAssets === "" ? null : String(filters.maxAssets)],
    ["minsizemb", filters.minSizeMb === "" ? null : String(filters.minSizeMb)],
    ["maxsizemb", filters.maxSizeMb === "" ? null : String(filters.maxSizeMb)],
    ["assets", filters.assetFilter],
    ["seriesmode", filters.seriesFilter],
    ["serieskey", filters.seriesKey],
    ["seriessource", filters.seriesKey ? filters.seriesSource : null],
    ["seriesname", filters.seriesKey ? filters.seriesLabel : null],
    ["revision", filters.revisionFilter],
    ["acquisition", filters.acquisitionFilter],
    ["localedit", filters.editFilter],
    ["cover", filters.coverFilter],
    ["datefield", filters.dateFrom || filters.dateTo ? filters.dateField : null],
    ["datefrom", filters.dateFrom || null],
    ["dateto", filters.dateTo || null],
  ];
  for (const [key, value] of single) { if (value) params.set(key, value); else params.delete(key); }
}

/** 保存した検索に入っている条件を読み戻す。`membershipShelf` は、読みかけと改稿の棚を絞り込みと別に持っていた頃の形。 */
export function parseSavedParams(json: string): {
  tab: LibraryTab;
  filters: Filters;
  sortBy: LibrarySortBy;
  sortOrder: LibrarySortOrder;
  entityScope: EntityScopeFilters;
  entitySortBy: EntitySortBy;
  entitySortOrder: LibrarySortOrder;
  collectionSortBy: CollectionSortBy;
  collectionSortOrder: LibrarySortOrder;
  searchMode: "smart" | "exact" | "semantic" | null;
  versionScope: LibraryVersionScope;
} {
  try {
    const raw = JSON.parse(json) as {
      tab?: unknown;
      filters?: unknown;
      sortBy?: unknown;
      sortOrder?: unknown;
      entityScope?: unknown;
      entitySortBy?: unknown;
      entitySortOrder?: unknown;
      collectionSortBy?: unknown;
      collectionSortOrder?: unknown;
      searchMode?: unknown;
      versionScope?: unknown;
      membershipShelf?: unknown;
    };
    const sortBy = parseSortBy(raw.sortBy);
    const entitySortBy = parseEntitySortBy(raw.entitySortBy);
    const collectionSortBy = parseCollectionSortBy(raw.collectionSortBy);
    return {
      tab: parseLibraryTab(typeof raw.tab === "string" ? raw.tab : null),
      filters: normalizeFilters({ ...(raw.filters && typeof raw.filters === "object" ? raw.filters : {}), ...(raw.membershipShelf === "reading" ? { readingState: "reading" } : {}), revisionFilter: raw.membershipShelf === "revised" ? "revised" : (raw.filters as Partial<Filters> | undefined)?.revisionFilter }),
      sortBy,
      sortOrder: parseSortOrder(raw.sortOrder, defaultSortOrderFor(sortBy)),
      entityScope: normalizeEntityScope(raw.entityScope),
      entitySortBy,
      entitySortOrder: parseSortOrder(raw.entitySortOrder, defaultSortOrderFor(entitySortBy)),
      collectionSortBy,
      collectionSortOrder: parseSortOrder(raw.collectionSortOrder, defaultSortOrderFor(collectionSortBy)),
      // 「言葉で探す」で作った検索は、意味の検索として保存されなければ
      // 意味がない。字面の検索に落として開き直すと、**モデルが言い換えた
      // 文字列で字面検索する**という、どちらとも違うものになる。
      searchMode: raw.searchMode === "semantic" || raw.searchMode === "exact" || raw.searchMode === "smart" ? raw.searchMode : null,
      versionScope: raw.versionScope === "all" ? "all" : "current",
    };
  } catch {
    // 条件が読めない保存した検索でも、絞り込みなしでライブラリを開く。作品の一覧が
    // あるはずの場所にエラーを出すよりよい。
    return {
      tab: "works",
      filters: initialFilters,
      sortBy: "saved",
      sortOrder: "desc",
      entityScope: initialEntityScope,
      entitySortBy: "work_count",
      entitySortOrder: "desc",
      collectionSortBy: "created_at",
      collectionSortOrder: "desc",
      searchMode: null,
      versionScope: "current",
    };
  }
}

function assetFilterName(value: LibraryAssetFilter) {
  if (value === "has_assets") return "添付あり";
  if (value === "no_assets") return "添付なし";
  if (value === "has_images") return "画像あり";
  if (value === "has_files") return "ファイルあり";
  return "画像とファイルあり";
}

function seriesFilterName(value: LibrarySeriesFilter) {
  return value === "in_series" ? "シリーズ作品" : "単発作品";
}

function revisionFilterName(value: LibraryRevisionFilter) {
  return ({ revised: "改稿あり", first_version: "改稿の保存なし", pending_revision: "未保存の改稿あり", saved_revisions: "保存済みの改稿あり" })[value];
}

function editFilterName(value: LibraryEditFilter) {
  return value === "edited" ? "ローカル編集あり" : "ローカル編集なし";
}

function coverFilterName(value: LibraryCoverFilter) {
  return value === "has_cover" ? "表紙あり" : "表紙なし";
}

function dateFieldName(value: LibraryDateField) {
  return dateFieldLabel(value);
}

/** 効いている条件の一つ。`without` は、その条件だけを外した後の値。 */
interface FilterCondition {
  label: string;
  exclude?: boolean;
  without: { filters?: Filters; entityScope?: EntityScopeFilters; versionScope?: LibraryVersionScope };
}

/** 効いている条件を、画面に出す言葉で並べる。検索欄の札と、保存した検索の要約が同じ言葉を使う。 */
export function filterConditions(tab: LibraryTab, filters: Filters, entityScope: EntityScopeFilters, versionScope: LibraryVersionScope): FilterCondition[] {
  if (tab === "collections") return [];
  const list: FilterCondition[] = [];
  const add = (shown: unknown, label: string, change: Partial<Filters>, exclude?: boolean) => {
    if (shown) list.push({ label, exclude, without: { filters: { ...filters, ...change } } });
  };
  const addScope = (shown: unknown, label: string, change: Partial<EntityScopeFilters>) => {
    if (shown) list.push({ label, without: { entityScope: { ...entityScope, ...change } } });
  };
  const except = (values: string[], value: string) => values.filter((item) => item !== value);
  if (tab === "works" && versionScope === "all") list.push({ label: "検索対象: 過去版も", without: { versionScope: "current" } });
  for (const source of filters.sources) add(true, providerLabel(source), { sources: except(filters.sources, source) });
  add(filters.contentType, `種別: ${contentTypeLabel(filters.contentType ?? "")}`, { contentType: null });
  add(filters.favorite, "お気に入り", { favorite: false });
  if (filters.readingState) add(true, READING_STATE_LABEL[filters.readingState], { readingState: null });
  add(filters.excludeFavorite, "お気に入り以外", { excludeFavorite: false });
  add(filters.watch, filters.watch === "watched" ? "更新監視中" : "未監視", { watch: null });
  for (const author of filters.authorsInclude) add(true, `作者: ${author}`, { authorsInclude: except(filters.authorsInclude, author) });
  for (const author of filters.authorsExclude) add(true, `除外 作者: ${author}`, { authorsExclude: except(filters.authorsExclude, author) }, true);
  for (const tag of filters.tagsInclude) add(true, `#${tag}`, { tagsInclude: except(filters.tagsInclude, tag) });
  for (const tag of filters.tagsExclude) add(true, `除外 #${tag}`, { tagsExclude: except(filters.tagsExclude, tag) }, true);
  add(filters.seriesKey, `シリーズ: ${filters.seriesLabel || filters.seriesKey}`, { seriesKey: null, seriesSource: null, seriesLabel: "" });
  if (filters.seriesFilter) add(true, seriesFilterName(filters.seriesFilter), { seriesFilter: null });
  if (filters.assetFilter) add(true, assetFilterName(filters.assetFilter), { assetFilter: null });
  if (filters.revisionFilter) add(true, revisionFilterName(filters.revisionFilter), { revisionFilter: null });
  if (filters.acquisitionFilter) add(true, acquisitionFilterName(filters.acquisitionFilter), { acquisitionFilter: null });
  if (filters.editFilter) add(true, editFilterName(filters.editFilter), { editFilter: null });
  if (filters.coverFilter) add(true, coverFilterName(filters.coverFilter), { coverFilter: null });
  add(filters.minChars !== "", `${formatNumber(Number(filters.minChars))}文字以上`, { minChars: "" });
  add(filters.maxChars !== "", `${formatNumber(Number(filters.maxChars))}文字以下`, { maxChars: "" });
  add(filters.minAssets !== "", `添付${formatNumber(Number(filters.minAssets))}件以上`, { minAssets: "" });
  add(filters.maxAssets !== "", `添付${formatNumber(Number(filters.maxAssets))}件以下`, { maxAssets: "" });
  add(filters.minSizeMb !== "", `容量${formatNumber(Number(filters.minSizeMb))} MB以上`, { minSizeMb: "" });
  add(filters.maxSizeMb !== "", `容量${formatNumber(Number(filters.maxSizeMb))} MB以下`, { maxSizeMb: "" });
  add(filters.dateFrom || filters.dateTo, `${dateFieldName(filters.dateField)}: ${filters.dateFrom || "指定なし"}〜${filters.dateTo || "指定なし"}`, { dateFrom: "", dateTo: "" });
  if (tab === "works") return list;
  addScope(entityScope.watch, entityScope.watch === "watched" ? "監視中" : entityScope.watch === "paused" ? "停止中" : "未登録", { watch: null });
  addScope(entityScope.minWorkCount !== "" && entityScope.minWorkCount > 1, `${entityScope.minWorkCount}作品以上`, { minWorkCount: "" });
  if (tab === "series") addScope(entityScope.concluded !== null, entityScope.concluded ? "完結" : "連載中", { concluded: null });
  return list;
}

export const LIBRARY_TAB_LABEL: Record<LibraryTab, string> = { works: "作品", people: "作者・クリエイター", series: "シリーズ", collections: "コレクション" };

/** 条件を一行にまとめる。三つ目からは数だけを言う。 */
export function summarizeConditions(query: string | null, conditions: { label: string }[]): string {
  const parts = [...(query?.trim() ? [`「${query.trim()}」`] : []), ...conditions.map((condition) => condition.label)];
  return parts.length > 2 ? `${parts.slice(0, 2).join("・")}・ほか${parts.length - 2}件` : parts.join("・");
}

/** 保存した検索が何を探すかの一行。条件が無ければ、どの一覧かを言う。 */
export function savedSearchSummary(record: Pick<SavedSearchRecord, "query" | "paramsJson">): string {
  const saved = parseSavedParams(record.paramsJson);
  const conditions = filterConditions(saved.tab, saved.filters, saved.entityScope, saved.versionScope);
  const summary = summarizeConditions(record.query, conditions);
  return saved.tab === "works" ? summary || "すべての作品" : [LIBRARY_TAB_LABEL[saved.tab], summary].filter(Boolean).join("・");
}
