import { getIpc } from "@/services/ipc";
import { DATE_FIELD_OPTIONS, dateFieldLabel } from "@shared/dateFields";
import { providerLabel } from "@shared/brand/providers";
import { SEARCH_SOURCES } from "@shared/mobileApi";
import { SeriesFilterSelect } from "./SeriesFilterSelect";
import { ActionRow } from "@/components/ActionRow";
import { parseSearchMode, useDefaultSearchMode } from "@/lib/searchPreferences";
import { SearchMethodMenu } from "@/components/SearchMethodMenu";
import { FilterChoiceGroup, FilterMultiChoiceGroup } from "@/components/FilterChoiceGroup";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { acquisitionFilters, acquisitionFilterName, parseAcquisitionFilter } from "@/lib/acquisition";
import type { LibraryAcquisitionFilter } from "@/types/library";
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Combobox,
  Divider,
  Group,
  Indicator,
  Menu,
  Modal,
  NumberInput,
  Paper,
  Popover,
  SegmentedControl,
  Select,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  Tooltip,
  UnstyledButton,
  VisuallyHidden,
  useCombobox,
} from "@mantine/core";
import { useDebouncedValue, useDisclosure, useLocalStorage } from "@mantine/hooks";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Icons, IconSize } from "@/lib/icons";
import { useAppNavigate, useAppSearchParams } from "@/app/router";
import { useWorkspace } from "@/app/WorkspaceContext";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { ListPager, PagingModeToggle, useBoundedNumberedPage, usePageSize, usePagingMode, type PagingScope } from "@/components/ListPager";
import { ScrollToTop } from "@/components/ScrollToTop";
import { contentTypeLabel, errorMessage, formatNumber } from "@/lib/format";
import { ProviderMark } from "@/lib/providers";
import { scrollViewportToTop } from "@/lib/scroll";
import { usePendingPageScroll, useSpendPendingPageScroll } from "@/features/library/usePendingPageScroll";
import { VirtualizedWorkList } from "@/features/library/VirtualizedWorkList";
import { invalidateShelf, searchShelf, searchShelfEntities, ShelfUnsupportedError, type ShelfEntityFacet } from "@/features/library/shelf";
import { LibraryShelfMenu } from "./LibraryShelfMenu";
import { MotionTabs as Tabs } from "@/components/MotionTabs";
import { parseViewMode, useViewMode } from "@/lib/viewMode";
import { entityKey, VirtualizedEntityGrid } from "@/features/library/VirtualizedEntityGrid";
import { shelfExportEntityArchive } from "@/services/shelfBackupApi";
import { openSingleDialog } from "@/services/dialogApi";
import { SearchAssistModal } from "@/features/assist/SearchAssistModal";
import { usePageAssist } from "@/app/PageAssistContext";
import { FilterToken } from "@/components/FilterToken";
import { filterCollections } from "@/features/collections/CollectionsPanel";
import { workCollectionsQueryOptions } from "@/features/collections/collectionQueries";
import { ActiveConditions, type ActiveCondition } from "./ActiveConditions";
import { AddToCollectionModal } from "@/features/collections/AddToCollectionModal";
import { NamedWorkList } from "@/components/NamedWorkList";
import { CollectionsPanel } from "@/features/collections/CollectionsPanel";
import { boundedInfiniteListOptions, INFINITE_LIST_MAX_PAGES } from "@/lib/queryLimits";
import {
  getSearchIndexStatus,
  upsertUpdateTarget,
} from "@/services/dbApi";
import { shelfClearReadingPositions, shelfRemoveWork, shelfSearchSuggest, shelfSetUserState, SHELF_WORK_ID } from "@/services/shelfApi";
import { shelfFilterFacets, shelfSearchFilterFacets } from "@/services/shelfHealthApi";
import { deleteSavedSearch, listSavedSearches, upsertSavedSearch } from "@/services/savedSearchApi";
import { forgetReadingPositions } from "@/features/library/readingShelf";
import { listPendingRevisionsCommand } from "@/services/updateJobApi";
import {
  defaultSortOrderFor,
  COLLECTION_SORT_OPTIONS,
  ENTITY_SORT_OPTIONS,
  parseCollectionSortBy,
  parseEntitySortBy,
  parseSortChoice,
  parseSortOrder,
  SEARCH_SORT_OPTIONS,
  sortChoice,
  sortKeys,
  WORK_SORT_OPTIONS,
} from "@/features/library/sortOptions";
import type { CollectionSortBy } from "@/types/collections";
import type { EntityFacet, EntityFacetScope, EntitySortBy, FacetCount, LibraryAssetFilter, LibraryCoverFilter, LibraryDateField, LibraryEditFilter, LibraryRevisionFilter, LibrarySeriesFilter, LibrarySortBy, LibrarySortOrder, LibraryVersionScope, LibraryWatchFilter, ShelfEntry, SavedSearchRecord, SearchSuggestion, SearchParams, SearchResult } from "@/types/library";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";

type LibraryTab = "works" | "people" | "series" | "collections";
type SavedMembershipShelf = "reading" | "revised" | null;

interface Filters {
  sources: string[];
  contentType: string | null;
  favorite: boolean;
  readingOnly: boolean;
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

const initialFilters: Filters = {
  sources: [], contentType: null, favorite: false, readingOnly: false, excludeFavorite: false, watch: null,
  authorsInclude: [], authorsExclude: [], tagsInclude: [], tagsExclude: [],
  tagMode: "and", minChars: "", maxChars: "", minAssets: "", maxAssets: "", minSizeMb: "", maxSizeMb: "", assetFilter: null, seriesFilter: null, seriesKey: null, seriesSource: null, seriesLabel: "",
  revisionFilter: null, acquisitionFilter: null, editFilter: null, coverFilter: null,
  dateField: "saved", dateFrom: "", dateTo: "",
};

const sourceOptions = SEARCH_SOURCES.map((value) => ({ value, label: providerLabel(value) }));
const sourceSearchKeywords: Record<string, string> = { pixiv: "ピクシブ", fanbox: "ファンボックス" };

/**
 * 一覧そのものにかける条件。
 *
 * 上の `Filters` は「配下の作品」にかかる。こちらは束ね自身の性質 - 追いかけて
 * いるか、何作品以上あるか、完結しているか。同じ引き出しに置くが、見出しで
 * 分ける。「監視中」が作品の話か作者の話か、読めなくなるため。
 */
interface EntityScopeFilters {
  watch: "watched" | "paused" | "unwatched" | null;
  minWorkCount: number | "";
  /** シリーズだけ。null は指定なし。 */
  concluded: boolean | null;
}

const initialEntityScope: EntityScopeFilters = { watch: null, minWorkCount: "", concluded: null };

function parseEntityWatch(value: unknown): EntityScopeFilters["watch"] {
  return value === "watched" || value === "paused" || value === "unwatched" ? value : null;
}

function readEntityScope(params: URLSearchParams): EntityScopeFilters {
  const concluded = params.get("edone");
  return {
    watch: parseEntityWatch(params.get("ewatch")),
    minWorkCount: numericParam(params.get("emin")),
    concluded: concluded === "1" ? true : concluded === "0" ? false : null,
  };
}

function writeEntityScope(params: URLSearchParams, scope: EntityScopeFilters) {
  const single: [string, string | null][] = [
    ["ewatch", scope.watch],
    ["emin", scope.minWorkCount === "" || scope.minWorkCount <= 1 ? null : String(scope.minWorkCount)],
    ["edone", scope.concluded === null ? null : scope.concluded ? "1" : "0"],
  ];
  for (const [key, value] of single) { if (value) params.set(key, value); else params.delete(key); }
}

function entityScopeCount(scope: EntityScopeFilters): number {
  return Number(Boolean(scope.watch))
    + Number(scope.minWorkCount !== "" && scope.minWorkCount > 1)
    + Number(scope.concluded !== null);
}

/** 一括で EPUB キューへ送るとき、1つの作者・シリーズから取る作品数の上限。 */
const ENTITY_BULK_WORK_LIMIT = 500;
const MAX_SEARCH_LENGTH = 512;
/** 検索中だけ出す。検索中はこれが既定で、backend は列ではなく点数で並べる。 */
const SORT_VALUES = sortKeys(SEARCH_SORT_OPTIONS);

function parseLibraryTab(value: string | null): LibraryTab {
  return value === "people" || value === "series" || value === "collections" ? value : "works";
}

function parseWatchFilter(value: unknown): LibraryWatchFilter | null {
  return value === "watched" || value === "unwatched" ? value : null;
}

function normalizeEntityScope(value: unknown): EntityScopeFilters {
  if (!value || typeof value !== "object") return initialEntityScope;
  const candidate = value as Partial<EntityScopeFilters>;
  return {
    watch: parseEntityWatch(candidate.watch),
    minWorkCount: numericFilter(candidate.minWorkCount),
    concluded: typeof candidate.concluded === "boolean" ? candidate.concluded : null,
  };
}

function parseAssetFilter(value: unknown): LibraryAssetFilter | null {
  return value === "has_assets" || value === "no_assets" || value === "has_images" || value === "has_files" || value === "has_images_and_files" ? value : null;
}

function parseSeriesFilter(value: unknown): LibrarySeriesFilter | null {
  return value === "in_series" || value === "standalone" ? value : null;
}

function parseRevisionFilter(value: unknown): LibraryRevisionFilter | null {
  if (value === "has_history") return "revised";
  return value === "revised" || value === "first_version" || value === "pending_revision" || value === "saved_revisions" ? value : null;
}

function parseEditFilter(value: unknown): LibraryEditFilter | null {
  return value === "edited" || value === "unedited" ? value : null;
}

function parseCoverFilter(value: unknown): LibraryCoverFilter | null {
  return value === "has_cover" || value === "no_cover" ? value : null;
}

function parseDateField(value: unknown): LibraryDateField {
  return value === "published" || value === "updated" ? value : "saved";
}

function dateFilter(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const [year, month, day] = value.split("-").map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth[month - 1] ? value : "";
}

function parseSortBy(value: unknown): LibrarySortBy {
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

function stringList(value: unknown): string[] {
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

function numericFilter(value: unknown): number | "" {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : "";
}

function numericParam(value: string | null): number | "" {
  return numericFilter(value === null ? null : Number.parseInt(value, 10));
}

function numericFilterOrNull(value: unknown): number | null {
  const normalized = numericFilter(value);
  return normalized === "" ? null : normalized;
}

function decimalFilter(value: unknown): number | "" {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : "";
}

function decimalParam(value: string | null): number | "" {
  if (value === null || value.trim() === "") return "";
  return decimalFilter(Number(value));
}

function sizeMbToBytesOrNull(value: unknown): number | null {
  const sizeMb = decimalFilter(value);
  if (sizeMb === "") return null;
  const bytes = Math.round(sizeMb * 1024 * 1024);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

function normalizeFilters(value: unknown): Filters {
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
    readingOnly: candidate.readingOnly === true,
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
function readFilters(params: URLSearchParams): Filters {
  return normalizeFilters({
    sources: params.getAll("source"),
    contentType: params.get("type"),
    favorite: params.get("favorite") === "1",
    readingOnly: params.get("shelf") === "reading",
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

function writeFilters(params: URLSearchParams, filters: Filters) {
  params.delete("revised");
  if (filters.readingOnly) params.set("shelf", "reading"); else if (params.get("shelf") === "reading") params.delete("shelf");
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

/** 保存した検索に入っている条件を読み戻す。どれだけ古いものでも読む。 */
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
  membershipShelf: SavedMembershipShelf;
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
      filters: normalizeFilters({ ...(raw.filters && typeof raw.filters === "object" ? raw.filters : {}), readingOnly: raw.membershipShelf === "reading" || (raw.filters as Partial<Filters> | undefined)?.readingOnly === true, revisionFilter: raw.membershipShelf === "revised" ? "revised" : (raw.filters as Partial<Filters> | undefined)?.revisionFilter }),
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
      membershipShelf: raw.membershipShelf === "reading" || raw.membershipShelf === "revised" ? raw.membershipShelf : null,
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
      membershipShelf: null,
    };
  }
}

function SaveSearchForm({ defaultName, onConfirm }: { defaultName: string; onConfirm: (name: string) => void }) {
  const [name, setName] = useState(defaultName);
  const trimmed = name.trim();
  const submit = () => { if (trimmed) onConfirm(trimmed); };
  return (
    <Stack gap="sm">
      <TextInput
        label="名前"
        description="サイドバーの「保存した検索」に、この名前で並びます。"
        value={name}
        maxLength={80}
        data-autofocus
        onChange={(event) => setName(event.currentTarget.value)}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); submit(); } }}
      />
      <Text size="xs" c="dimmed">同じ名前で保存すると、その検索を置き換えます。</Text>
      <ActionRow>
        <Button variant="default" onClick={() => modals.close(SAVE_SEARCH_MODAL)}>キャンセル</Button>
        <Button disabled={!trimmed} onClick={submit}>保存</Button>
      </ActionRow>
    </Stack>
  );
}

const SAVE_SEARCH_MODAL = "save-search";

function openSaveSearchModal(defaultName: string, onConfirm: (name: string) => void) {
  modals.open({
    modalId: SAVE_SEARCH_MODAL,
    title: "この検索条件を保存",
    children: <SaveSearchForm defaultName={defaultName} onConfirm={(name) => { modals.close(SAVE_SEARCH_MODAL); onConfirm(name); }} />,
  });
}

const MANAGE_SEARCH_MODAL = "manage-saved-searches";

function openManageSavedSearches(saved: SavedSearchRecord[], onDelete: (id: string) => void) {
  modals.open({
    modalId: MANAGE_SEARCH_MODAL,
    title: "保存した検索を整理",
    children: (
      <Stack gap="xs">
        {saved.length === 0
          ? <Text size="sm" c="dimmed">保存した検索はまだありません。</Text>
          : saved.map((item) => (
            <Group key={item.id} justify="space-between" wrap="nowrap">
              <Box miw={0}>
                <Text size="sm" fw={600} className="line-clamp-1">{item.name}</Text>
                {item.query && <Text size="xs" c="dimmed" className="line-clamp-1">{item.query}</Text>}
              </Box>
              <DangerButton
                size="compact-xs"
                leftSection={<Icons.delete size={IconSize.inline} />}
                onClick={() => onDelete(item.id)}
              >
                削除
              </DangerButton>
            </Group>
          ))}
        <ActionRow mt="sm">
          <Button variant="default" onClick={() => modals.close(MANAGE_SEARCH_MODAL)}>閉じる</Button>
        </ActionRow>
      </Stack>
    ),
  });
}

function uniqueWorks(pages: SearchResult[] | undefined) {
  const seen = new Set<string>();
  return pages?.flatMap((page) => page.items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  })) ?? [];
}

export default function LibraryPage() {
  const runtime = !getIpc().isPreview;
  const queryClient = useQueryClient();
  const [urlParams, setUrlParams] = useAppSearchParams();
  // 検索語・タブ・お気に入りの指定は URL に置くので、履歴の移動や
  // /library?favorite=1 のような deep link で表示が実際に変わる。state にも写すと、
  // 書く側と読む側が変化のたびに互いを上書きする。
  const searchText = (urlParams.get("q") ?? "").slice(0, MAX_SEARCH_LENGTH);
  const tab = parseLibraryTab(urlParams.get("tab"));
  const versionScope: LibraryVersionScope = urlParams.get("versions") === "all" ? "all" : "current";
  const pageScroll = usePendingPageScroll();
  const armPendingPageScroll = pageScroll.arm;
  // 作品の意味索引を使う入口は、自然言語の補助だけ。普通の入力は常に字句検索。
  const [defaultSearchMode] = useDefaultSearchMode();
  const requestedSearchMode = urlParams.has("intent") ? parseSearchMode(urlParams.get("intent")) : defaultSearchMode;
  const resolvedSearchMode = versionScope === "all" && requestedSearchMode === "semantic" ? "smart" : requestedSearchMode;
  const semanticIntent = tab === "works" && resolvedSearchMode === "semantic";
  // writeUrl は URL 側の書き手。記憶した並び順は「既定はどれか」の判断にしか
  // 使わないので、参照で渡して依存関係を増やさない。
  const preferredSortRef = useRef<LibrarySortBy>("saved");
  const writeUrl = useCallback((patch: {
    q?: string;
    tab?: LibraryTab;
    sortBy?: LibrarySortBy | null;
    sortOrder?: LibrarySortOrder;
    entitySortBy?: EntitySortBy | null;
    entitySortOrder?: LibrarySortOrder;
    collectionSortBy?: CollectionSortBy | null;
    collectionSortOrder?: LibrarySortOrder;
    saved?: string | null;
    searchMode?: "smart" | "exact" | "semantic" | null;
    versionScope?: LibraryVersionScope;
    membershipShelf?: SavedMembershipShelf;
    filters?: Filters;
    entityScope?: EntityScopeFilters | null;
  }) => {
    const next = new URLSearchParams(urlParams);
    const q = patch.q ?? searchText;
    const nextTab = patch.tab ?? tab;
    const nextSort = patch.sortBy === null
      ? resolveSortBy(null, Boolean(q), preferredSortRef.current)
      : patch.sortBy ?? resolveSortBy(urlParams.get("sort"), Boolean(q), preferredSortRef.current);
    // 何か変えれば、元の保存した検索ではなくなる。呼び出し側が適用している場合を除き、
    // 印を外す。
    if (patch.saved) next.set("saved", String(patch.saved)); else next.delete("saved");
    if (q) next.set("q", q); else next.delete("q");
    if (patch.searchMode !== undefined) next.set("intent", patch.searchMode ?? "smart");
    const nextVersionScope = patch.versionScope ?? versionScope;
    if (nextVersionScope === "all") {
      next.set("versions", "all");
      // 以前の版には意味ベクトルがない。この範囲は明示の字句検索なので、URL も操作部と
      // 同じことを示す必要がある。
      if (next.get("intent") === "semantic") next.set("intent", "smart");
    } else {
      next.delete("versions");
    }
    if (patch.membershipShelf !== undefined) {
      next.delete("shelf");
      next.delete("revised");
      if (patch.membershipShelf === "reading") next.set("shelf", "reading");
      if (patch.membershipShelf === "revised") next.set("revised", "1");
    }
    if (nextTab !== "works") next.set("tab", nextTab); else next.delete("tab");
    // タブを移ったら、いま並んでいる方の指定は連れて行かない。作者とシリーズは
    // 別の並びを覚えているので、住所に残った `esort` が移った先を上書きすると
    // 覚えてある方が出てこない。
    if (patch.tab !== undefined && patch.tab !== tab) {
      next.delete("esort");
      next.delete("eorder");
    }
    if (patch.filters) writeFilters(next, normalizeFilters(patch.filters));
    if (patch.entityScope !== undefined) writeEntityScope(next, patch.entityScope ?? initialEntityScope);
    // 一覧の並べ替えは、作品の並べ替えとは別の語彙・別の既定を持つ。
    // 同じ鍵に載せると、作者タブで「文字数が多い順」のような無効な値が残る。
    if (patch.entitySortBy === null) {
      next.delete("esort");
      next.delete("eorder");
    } else if (patch.entitySortBy) {
      const order = patch.entitySortOrder ?? defaultSortOrderFor(patch.entitySortBy);
      // キーのない既定以外の向きは、覚えているキーが違う端末では曖昧になる。
      // 向きを書くときはキーも必ず残す。
      if (patch.entitySortBy !== "work_count" || order !== defaultSortOrderFor(patch.entitySortBy)) next.set("esort", patch.entitySortBy);
      else next.delete("esort");
      if (order !== defaultSortOrderFor(patch.entitySortBy)) next.set("eorder", order);
      else next.delete("eorder");
    }
    if (patch.collectionSortBy === null) {
      next.delete("csort");
      next.delete("corder");
    } else if (patch.collectionSortBy) {
      const order = patch.collectionSortOrder ?? defaultSortOrderFor(patch.collectionSortBy);
      if (patch.collectionSortBy !== "created_at" || order !== defaultSortOrderFor(patch.collectionSortBy)) next.set("csort", patch.collectionSortBy);
      else next.delete("csort");
      if (order !== defaultSortOrderFor(patch.collectionSortBy)) next.set("corder", order);
      else next.delete("corder");
    }
    // 既定は検索語の有無で変わるので、いまの状態の既定と違う選択のときだけ
    // 引数を書く。
    if (patch.sortBy === null) {
      next.delete("sort");
      next.delete("order");
    } else if (nextSort !== resolveSortBy(null, Boolean(q), preferredSortRef.current)) next.set("sort", nextSort); else next.delete("sort");
    if (patch.sortBy !== null && (patch.sortBy !== undefined || patch.sortOrder !== undefined)) {
      const order = patch.sortOrder ?? defaultSortOrderFor(nextSort);
      if (order !== defaultSortOrderFor(nextSort)) {
        next.set("sort", nextSort);
        next.set("order", order);
      } else next.delete("order");
    }
    // ある条件の 7 ページ目は、別の条件の 7 ページ目ではない。
    next.delete("page");
    if (next.toString() === urlParams.toString()) return;
    // **一覧が総入れ替えになる操作は、先頭へ戻す。**
    //
    // 書き換えはすべて `replace` なので、履歴に紐づくスクロール復元は動かない
    // （`AppFrame` は replace では位置を触らない - タブや並べ替えで足元が
    // 動かないようにするための決まりである）。ところが検索語や絞り込みを
    // 変えると中身は別物になるのに、画面は前の一覧の 12000px 地点に立った
    // ままだった。上位150件を一度も見ないまま「150件目あたり」に置かれる。
    // ページ番号送りだけは先頭へ戻っていたので、**同じ「一覧が入れ替わる操作」
    // で挙動が割れていた。**
    //
    // タブの切り替えはこれまでどおり動かさない。タブは同じ画面の絞り込みで、
    // 押した先で足元が動くほうが分かりにくい。
    const replacesTheList =
      patch.q !== undefined
      || patch.filters !== undefined
      || patch.entityScope !== undefined
      || patch.sortBy !== undefined
      || patch.sortOrder !== undefined
      || patch.entitySortBy !== undefined
      || patch.entitySortOrder !== undefined
      || patch.collectionSortBy !== undefined
      || patch.collectionSortOrder !== undefined
      || patch.membershipShelf !== undefined
      || patch.saved !== undefined;
    if (patch.versionScope !== undefined || replacesTheList) armPendingPageScroll(next);
    setUrlParams(next, { replace: true });
  }, [armPendingPageScroll, searchText, setUrlParams, tab, urlParams, versionScope]);
  // タブの切り替えでページは動かさない。見ていたものはその場に残る。タブは同じ画面の
  // 絞り込みで、一覧の中身を変えるための操作で画面が動くのは、どの位置へ動くよりも悪い。
  const setTab = useCallback((next: LibraryTab) => writeUrl({ tab: next }), [writeUrl]);

  // 入力欄は打鍵が軽いよう自分の値を持ち、手が止まったら URL に反映する。書くのは入力だけ。
  // debounce した値から書き込みを導くと、その間に下で変わった URL (戻るボタン・deep link)
  // を古い打鍵が上書きし、2 つの書き手が繰り返し始めた。
  const [query, setQuery] = useState(searchText);
  const writeUrlRef = useRef(writeUrl);
  writeUrlRef.current = writeUrl;
  const searchTextRef = useRef(searchText);
  const queryWriteTimer = useRef<number | null>(null);
  const cancelPendingQueryWrite = () => {
    if (queryWriteTimer.current === null) return;
    window.clearTimeout(queryWriteTimer.current);
    queryWriteTimer.current = null;
  };
  useEffect(() => {
    searchTextRef.current = searchText;
    cancelPendingQueryWrite();
    setQuery((current) => (current === searchText ? current : searchText));
  }, [searchText]);
  useEffect(() => cancelPendingQueryWrite, []);
  const onQueryChange = useCallback((value: string) => {
    setQuery(value);
    cancelPendingQueryWrite();
    queryWriteTimer.current = window.setTimeout(() => {
      queryWriteTimer.current = null;
      if (value !== searchTextRef.current) writeUrlRef.current({ q: value });
    }, 260);
  }, []);

  // 読み込み方は一覧ごとに覚える。ここは一つの画面だが、作品・作者・
  // コレクションは件数も中身も違うので、同じ好みで縛る理由が無い。
  const pagingScope: PagingScope = tab === "works"
    ? "library-works"
    : tab === "collections"
      ? "library-collections"
      : "library-entities";
  const [pagingMode] = usePagingMode(pagingScope);
  const [pageSize] = usePageSize();
  // 並び順は「この人の見かた」なので覚える。検索語・絞り込み・ページ番号は
  // 「そのときの問い」なので覚えない（保存した検索がその役目を持っている）。
  const [storedSort, setStoredSort] = useLocalStorage<unknown>({ key: "piep.library-sort", defaultValue: "saved", getInitialValueInEffect: false });
  const [storedSortOrder, setStoredSortOrder] = useLocalStorage<unknown>({ key: "piep.library-sort-order", defaultValue: null, getInitialValueInEffect: false });
  const preferredSort = parseSortBy(storedSort);
  const preferredSortOrder = parseSortOrder(storedSortOrder, defaultSortOrderFor(preferredSort));
  preferredSortRef.current = preferredSort;
  const urlSortBy = resolveSortBy(urlParams.get("sort"), Boolean(searchText), preferredSort);
  const [sortBy, setSortByState] = useState<LibrarySortBy>(urlSortBy);
  useEffect(() => setSortByState((current) => current === urlSortBy ? current : urlSortBy), [urlSortBy]);
  const sortOrder = parseSortOrder(
    urlParams.get("order"),
    // 共有された URL で明示した並びのキーは、その自然な向きも持つ。そうしないと、覚えている
    // 好みがたまたま同じキーの端末では、キーの既定の向きなので `order` を省いた URL が
    // 黙って逆順になりうる。
    !urlParams.has("sort") && !searchText && sortBy === preferredSort
      ? preferredSortOrder
      : defaultSortOrderFor(sortBy),
  );
  // 関連度順の作品には点数の cursor しかない。entity のタブと、順を明示した作品は、
  // 範囲の決まったページを直接取れる。それ以外では、古い page の引数を黙って無視せず
  // 取り除く。
  const numberedPageEnabled = pagingMode === "pages" && (tab !== "works" || sortBy !== "relevance");
  const {
    page: pageParam,
    maxPage: maxDirectPage,
    limitNotice: pageLimitNotice,
    setPage,
  } = useBoundedNumberedPage(numberedPageEnabled, urlParams, setUrlParams, pageSize, armPendingPageScroll);
  const setSortBy = useCallback((next: LibrarySortBy, order: LibrarySortOrder = defaultSortOrderFor(next)) => {
    setSortByState(next);
    // 関連度は検索の中でしか意味がない。次に開いたときの既定にはしない。
    if (next !== "relevance") {
      setStoredSort(next);
      setStoredSortOrder(order);
    }
    writeUrl({ sortBy: next, sortOrder: order });
  }, [setStoredSort, setStoredSortOrder, writeUrl]);
  // 作者・シリーズの並び。作品とは別に覚える - 同じ人でも、作品は保存順で
  // 見たいが作者は作品数で見たい、はふつうにある。
  //
  // 作者とシリーズも、互いに別に覚える。一つの鍵を分け合っていたので、
  // 作者を「名前順」にするとシリーズまで名前順になっていた。並びを選ぶのは
  // 「何を探しているか」であって、二つのタブで同じとは限らない。
  const [storedPersonSort, setStoredPersonSort] = useLocalStorage<unknown>({ key: "piep.library-entity-sort.person", defaultValue: null, getInitialValueInEffect: false });
  const [storedSeriesSort, setStoredSeriesSort] = useLocalStorage<unknown>({ key: "piep.library-entity-sort.series", defaultValue: null, getInitialValueInEffect: false });
  const [storedPersonSortOrder, setStoredPersonSortOrder] = useLocalStorage<unknown>({ key: "piep.library-entity-sort-order.person", defaultValue: null, getInitialValueInEffect: false });
  const [storedSeriesSortOrder, setStoredSeriesSortOrder] = useLocalStorage<unknown>({ key: "piep.library-entity-sort-order.series", defaultValue: null, getInitialValueInEffect: false });
  const storedEntitySort = tab === "series" ? storedSeriesSort : storedPersonSort;
  const setStoredEntitySort = tab === "series" ? setStoredSeriesSort : setStoredPersonSort;
  const storedEntitySortOrder = tab === "series" ? storedSeriesSortOrder : storedPersonSortOrder;
  const setStoredEntitySortOrder = tab === "series" ? setStoredSeriesSortOrder : setStoredPersonSortOrder;
  const entitySortBy = parseEntitySortBy(urlParams.get("esort") ?? storedEntitySort);
  const entitySortOrder = parseSortOrder(
    urlParams.get("eorder"),
    urlParams.has("esort")
      ? defaultSortOrderFor(entitySortBy)
      : parseSortOrder(storedEntitySortOrder, defaultSortOrderFor(entitySortBy)),
  );
  const setEntitySortBy = useCallback((next: EntitySortBy, order: LibrarySortOrder = defaultSortOrderFor(next)) => {
    setStoredEntitySort(next);
    setStoredEntitySortOrder(order);
    writeUrl({ entitySortBy: next, entitySortOrder: order });
  }, [setStoredEntitySort, setStoredEntitySortOrder, writeUrl]);
  const [storedCollectionSort, setStoredCollectionSort] = useLocalStorage<unknown>({ key: "piep.library-collection-sort", defaultValue: "created_at", getInitialValueInEffect: false });
  const [storedCollectionSortOrder, setStoredCollectionSortOrder] = useLocalStorage<unknown>({ key: "piep.library-collection-sort-order", defaultValue: null, getInitialValueInEffect: false });
  const collectionSortBy = parseCollectionSortBy(urlParams.get("csort") ?? storedCollectionSort);
  const collectionSortOrder = parseSortOrder(
    urlParams.get("corder"),
    urlParams.has("csort")
      ? defaultSortOrderFor(collectionSortBy)
      : parseSortOrder(storedCollectionSortOrder, defaultSortOrderFor(collectionSortBy)),
  );
  const setCollectionSortBy = useCallback((next: CollectionSortBy, order: LibrarySortOrder = defaultSortOrderFor(next)) => {
    setStoredCollectionSort(next);
    setStoredCollectionSortOrder(order);
    writeUrl({ collectionSortBy: next, collectionSortOrder: order });
  }, [setStoredCollectionSort, setStoredCollectionSortOrder, writeUrl]);
  const entityScope = useMemo(() => readEntityScope(urlParams), [urlParams]);
  const setEntityScope = useCallback((next: EntityScopeFilters) => writeUrl({ entityScope: next }), [writeUrl]);
  const entityScopeParam = useMemo<EntityFacetScope | null>(() => {
    const scope: EntityFacetScope = {
      watch: entityScope.watch,
      minWorkCount: entityScope.minWorkCount === "" || entityScope.minWorkCount <= 1 ? null : entityScope.minWorkCount,
      // 完結はシリーズだけの性質。作者タブへ持ち込まない。
      concluded: tab === "series" ? entityScope.concluded : null,
    };
    return scope.watch || scope.minWorkCount || scope.concluded !== null ? scope : null;
  }, [entityScope, tab]);
  const [view, setView] = useViewMode("library-works");
  // 保存した検索は、インストールごとのブラウザーの状態ではなくライブラリの一部。
  // サイドバーに並べられ、入れ直しても残る。
  const savedSearchesQuery = useQuery({
    queryKey: ["saved-searches"],
    queryFn: listSavedSearches,
    staleTime: 60_000,
  });
  // `?? []` を直に書くと、読み込み中は毎レンダー新しい配列になり、これを
  // 依存に持つ効果が毎回走る。
  const savedSearches = useMemo(() => savedSearchesQuery.data ?? [], [savedSearchesQuery.data]);
  const [filterOpened, filterDrawer] = useDisclosure(false);
  // コレクションの操作は、中身の側が同じ段の決まった場所へ描く。
  const [collectionTools, setCollectionTools] = useState<HTMLDivElement | null>(null);
  const [collectionCreate, setCollectionCreate] = useState<HTMLDivElement | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [collectOpened, collectModal] = useDisclosure(false);
  const [searchAssistOpened, searchAssist] = useDisclosure(false);
  const semanticCapability = useQuery({
    queryKey: ["search-index-status"],
    queryFn: getSearchIndexStatus,
    staleTime: 15_000,
  });
  // 選んだ作品。一覧から外れても操作できるよう作品ごと憶える。
  const [selectedWorks, setSelectedWorks] = useState<ShelfEntry[]>([]);
  const selectedWorkIds = useMemo(() => new Set(selectedWorks.map((work) => work.id)), [selectedWorks]);
  const toggleWorkSelected = useCallback((work: ShelfEntry, next: boolean) => setSelectedWorks((current) => next
    ? (current.some((item) => item.id === work.id) ? current : [...current, work])
    : current.filter((item) => item.id !== work.id)), []);
  // 作者・シリーズは行 ID を持たないので `source:sourceKey` で数える。
  const [selectedEntities, setSelectedEntities] = useState<EntityFacet[]>([]);
  // 「表示中をすべて選択」が読む、いま画面に出ている一覧。
  const entityItemsRef = useRef<EntityFacet[]>([]);
  const selectedEntityKeys = useMemo(() => new Set(selectedEntities.map(entityKey)), [selectedEntities]);
  const toggleEntity = useCallback((entity: EntityFacet, next: boolean) => {
    setSelectedEntities((current) => next
      ? (current.some((item) => entityKey(item) === entityKey(entity)) ? current : [...current, entity])
      : current.filter((item) => entityKey(item) !== entityKey(entity)));
  }, []);
  const { addToEpubQueue } = useWorkspace();

  // 持ち主は URL だけ。引数が消えたときに state の写しへ逃げると、戻る操作で絞り込みが
  // 外れなくなる。写しを持つこと自体が、作品から戻ると引き出しの条件が消える原因だった。
  // ページが unmount されても残るのは URL だけ。
  const filters = useMemo<Filters>(() => readFilters(urlParams), [urlParams]);
  const setFilters = useCallback((next: Filters) => writeUrl({ filters: next }), [writeUrl]);
  // 値で比べる。引数のオブジェクトは移動のたびに新しくなり、変化のたびに選択を消すと、
  // ページを送った瞬間に選択が捨てられた。
  const filterKey = useMemo(() => JSON.stringify(filters), [filters]);
  const entityScopeKey = useMemo(() => JSON.stringify(entityScopeParam), [entityScopeParam]);
  useEffect(() => { setSelectedWorks([]); setSelectedEntities([]); }, [searchText, filterKey, sortBy, sortOrder, tab, entitySortBy, entitySortOrder, collectionSortBy, collectionSortOrder, entityScopeKey]);

  // 「読みかけ」の絞り込みには、棚の持ち主の読書位置を使う。
  const shelfParam = urlParams.get("shelf");

  // 取り込んでいない改稿の印は、作品列とは別にカードへ表示するため取得する。
  const pendingRevisions = useQuery({
    queryKey: ["pending-revisions"],
    queryFn: listPendingRevisionsCommand,
    // 無効化は更新確認の側から届く（invalidateAfterUpdateJob）。
    // 隣の棚件数と同じ間隔にして、画面ごとに作法を変えない。
    staleTime: 30_000,
  });
  const onRevisedShelf = filters.revisionFilter === "revised";
  // 「改稿あり」は確認待ちだけではなく、手元の版数が実際に増えた作品も含む。
  // 補完だけの保存コピーは取得元の改稿に数えず、DB側で同じ定義を使う。
  const pendingRevisionIds = useMemo(
    () => new Set((pendingRevisions.data ?? []).map((entry) => entry.work)),
    [pendingRevisions.data],
  );

  // 関連度順は点数の cursor でたどり n ページ目がないので、番号は順を選んでからだけ出す。
  const numberedPages = numberedPageEnabled && tab === "works";
  const params = useMemo<SearchParams>(() => ({
    readingOnly: filters.readingOnly || null,
    text: searchText || null,
    // 取得元を両方選ぶのは指定なしと同じ。backend は取得元を 1 つしか受けず、ページを
    // 後から絞るとページ送りが壊れる。
    source: filters.sources.length === 1 ? filters.sources[0] : null,
    contentType: filters.contentType,
    favorite: filters.favorite ? true : filters.excludeFavorite ? false : null,
    authorsInclude: filters.authorsInclude.length ? filters.authorsInclude : null,
    authorsExclude: filters.authorsExclude.length ? filters.authorsExclude : null,
    tagsInclude: filters.tagsInclude.length ? filters.tagsInclude : null,
    tagsExclude: filters.tagsExclude.length ? filters.tagsExclude : null,
    tagFilterMode: filters.tagMode,
    minCharCount: numericFilterOrNull(filters.minChars),
    maxCharCount: numericFilterOrNull(filters.maxChars),
    minAssetCount: numericFilterOrNull(filters.minAssets),
    maxAssetCount: numericFilterOrNull(filters.maxAssets),
    minFileSizeBytes: sizeMbToBytesOrNull(filters.minSizeMb),
    maxFileSizeBytes: sizeMbToBytesOrNull(filters.maxSizeMb),
    assetFilter: filters.assetFilter,
    seriesFilter: filters.seriesFilter,
    seriesKey: filters.seriesKey,
    seriesSource: filters.seriesSource,
    revisionFilter: filters.revisionFilter,
    acquisitionFilter: filters.acquisitionFilter,
    editFilter: filters.editFilter,
    coverFilter: filters.coverFilter,
    dateField: filters.dateFrom || filters.dateTo ? filters.dateField : null,
    dateFrom: filters.dateFrom || null,
    dateTo: filters.dateTo || null,
    watchFilter: filters.watch,
    sortBy,
    sortOrder,
    limit: pageSize,
    // 番号ページは 1 ページを直接取り、スクロールは cursor でたどる。
    offset: numberedPages ? (pageParam - 1) * pageSize : null,
    // どちらのカードの並べ方も同じ ShelfEntry の項目を使う。値を固定してデータの形を
    // 保てば、表示だけの切り替えで新しい問い合わせや IPC の繰り返しが起きず、
    // 無限一覧の observer も作り直されない。
    projection: "libraryGallery",
    searchMode: resolvedSearchMode,
    versionScope,
  }), [searchText, filters, sortBy, sortOrder, numberedPages, pageParam, pageSize, resolvedSearchMode, versionScope]);

  // keyset でページを送る。固定の枠を取ってブラウザーで分けると、ライブラリがその枠で
  // 頭打ちになり、総数も誤って表示された。
  // プレビューでは見本の作品を同じ形で返す。
  const listing = useInfiniteQuery({
    ...boundedInfiniteListOptions,
    queryKey: ["shelf", params],
    queryFn: ({ pageParam }) => searchShelf({ ...params, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage, allPages) => {
      const cursor = lastPage.items.length ? lastPage.nextCursor : null;
      return cursor && !allPages.slice(0, -1).some((page) => page.nextCursor === cursor) ? cursor : undefined;
    },
    // 一覧を spinner に差し替えると、ページの高さが一気に縮み、ブラウザーがスクロール位置を
    // 一緒に詰める。次を取る間、表示中のページを残せば、形も利用者のいる場所も動かない。
    placeholderData: keepPreviousData,
    enabled: tab === "works",
    // 使えない条件は何度引いても使えない。
    retry: (failures, error) => !(error instanceof ShelfUnsupportedError) && failures < 2,
  });
  const facets = useQuery({
    queryKey: ["library-facets"],
    queryFn: shelfFilterFacets,
    enabled: filterOpened,
  });
  // 画面に並べる作品。
  const listedItems = useMemo(() => uniqueWorks(listing.data?.pages), [listing.data?.pages]);
  const listingPages = listing.data?.pages;
  const worksAtCacheLimit = !numberedPages
    && (listingPages?.length ?? 0) >= INFINITE_LIST_MAX_PAGES
    && Boolean(listing.hasNextPage);
  const totalCount = listingPages?.[0]?.totalEstimate ?? null;
  const searchMeta = listingPages?.[0]?.searchMeta;
  const workFilterCount = filters.sources.length + Number(Boolean(filters.contentType)) + Number(filters.favorite || filters.excludeFavorite) + Number(filters.readingOnly) + Number(Boolean(filters.watch)) + filters.authorsInclude.length + filters.authorsExclude.length + filters.tagsInclude.length + filters.tagsExclude.length + Number(filters.minChars !== "") + Number(filters.maxChars !== "") + Number(filters.minAssets !== "") + Number(filters.maxAssets !== "") + Number(filters.minSizeMb !== "") + Number(filters.maxSizeMb !== "") + Number(Boolean(filters.assetFilter)) + Number(Boolean(filters.seriesFilter)) + Number(Boolean(filters.seriesKey)) + Number(Boolean(filters.revisionFilter)) + Number(Boolean(filters.acquisitionFilter)) + Number(Boolean(filters.editFilter)) + Number(Boolean(filters.coverFilter)) + Number(Boolean(filters.dateFrom)) + Number(Boolean(filters.dateTo));
  // 束ね自身の条件も「適用中」に数える。数えないと、絞られている理由が
  // どこにも出ない一覧ができる。
  const visibleEntityScopeCount = entityScopeCount({
    ...entityScope,
    concluded: tab === "series" ? entityScope.concluded : null,
  });
  // コレクションの結果が持つのは、いまは名前の検索と並び順だけ。残している作品や
  // entity の条件が効いているとは言わず、ほかのタブに戻ったときのために条件は保つ。
  const activeFilterCount = tab === "collections"
    ? 0
    : workFilterCount + (tab === "works" ? Number(versionScope === "all") : visibleEntityScopeCount);
  const workSelectionCount = selectedWorks.length;
  const selectionCount = tab === "works" ? workSelectionCount : selectedEntities.length;
  const allLoadedSelected = listedItems.length > 0 && listedItems.every((work) => selectedWorkIds.has(work.id));
  // 棚では消さずに棚から外す（版・編集・コレクションの記録は残り、もう一度保存すると戻る）。
  const shelfRemoveMutation = useMutation({
    mutationFn: async (works: ShelfEntry[]) => {
      if (!runtime) throw new Error("プレビューでは変更できません");
      for (const work of works) await shelfRemoveWork(work.id);
      return works.length;
    },
    onSuccess: (count) => {
      notifications.show({ color: "green", message: `${formatNumber(count)}件を棚から外しました` });
      setSelectedWorks([]); setSelectionMode(false);
    },
    onError: (error) => notifications.show({ color: "red", title: "外せません", message: errorMessage(error) }),
    onSettled: () => { void invalidateShelf(queryClient); },
  });
  const selectionMutation = useMutation({
    // 選んだ作品ごとではなく、まとめて 1 回の command にする。大きな選択では、以前は
    // 何千もの invoke が同時に飛んだ。
    mutationFn: async ({ action }: { action: "favorite" | "watch" | "unwatch" }) => {
      if (!runtime) return workSelectionCount;
      // 棚の利用者の状態は作品ごとの書き込み。順に書き、途中で失敗したらそこで止める。
      const change = action === "favorite" ? { favorite: true } : { watching: action === "watch" };
      for (const work of selectedWorks) await shelfSetUserState(work.id, change);
      return selectedWorks.length;
    },
    onSuccess: (count, input) => {
      notifications.show({
        color: "green",
        message: input.action === "unwatch"
          ? `${formatNumber(count)}件の更新監視を止めました`
          : `${formatNumber(count)}件を${input.action === "favorite" ? "お気に入り" : "更新監視"}に追加しました`,
      });
      void invalidateShelf(queryClient);
      queryClient.invalidateQueries({ queryKey: ["library-shelf-counts"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: (error) => {
      // 途中まで書けたぶんは画面に出す。
      void invalidateShelf(queryClient);
      notifications.show({ color: "red", title: "一括操作に失敗しました", message: errorMessage(error) });
    },
  });

  const suggestedName = () => query.trim()
    || [filters.sources.join("・"), filters.authorsInclude.join("・"), filters.tagsInclude.map((tag) => `#${tag}`).join(" ")].filter(Boolean).join(" / ")
    || (tab === "collections" ? "すべてのコレクション" : tab === "people" ? "すべての作者・クリエイター" : tab === "series" ? "すべてのシリーズ" : "すべての作品");

  const saveMutation = useMutation({
    mutationFn: (name: string) => upsertSavedSearch({
      name,
      query: query.slice(0, MAX_SEARCH_LENGTH) || null,
      // 検索の種類も条件のうち。保存しないと、開き直したときに別の検索になる。
      paramsJson: JSON.stringify({
        tab,
        filters: tab === "collections" ? initialFilters : normalizeFilters(filters),
        sortBy,
        sortOrder,
        entityScope: tab === "people" || tab === "series" ? entityScope : initialEntityScope,
        entitySortBy,
        entitySortOrder,
        collectionSortBy,
        collectionSortOrder,
        searchMode: tab === "works" ? resolvedSearchMode : null,
        versionScope: tab === "works" ? versionScope : "current",
        membershipShelf: tab === "collections" ? null : shelfParam === "reading" ? "reading" : onRevisedShelf ? "revised" : null,
      }),
    }),
    onSuccess: (record) => {
      notifications.show({ color: "green", title: "検索を保存しました", message: `サイドバーの「保存した検索」から開けます · ${record.name}` });
      queryClient.invalidateQueries({ queryKey: ["saved-searches"] });
      writeUrl({ saved: record.id });
    },
    onError: (error) => notifications.show({ color: "red", title: "検索を保存できません", message: errorMessage(error) }),
  });
  const deleteSavedMutation = useMutation({
    mutationFn: (id: string) => deleteSavedSearch(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["saved-searches"] });
      notifications.show({ color: "gray", message: "保存した検索を削除しました" });
    },
    onError: (error) => notifications.show({ color: "red", title: "削除できません", message: errorMessage(error) }),
  });

  const saveCurrentSearch = () => {
    if (!runtime) {
      notifications.show({ color: "piep", message: "検索の保存はデスクトップアプリで利用できます" });
      return;
    }
    openSaveSearchModal(suggestedName(), (name) => saveMutation.mutate(name));
  };

  const applySavedSearch = useCallback((record: SavedSearchRecord) => {
    const parsed = parseSavedParams(record.paramsJson);
    if (parsed.tab === "works") setSortByState(parsed.sortBy);
    const nextQuery = record.query ?? "";
    cancelPendingQueryWrite();
    setQuery(nextQuery);
    writeUrl({
      q: nextQuery,
      tab: parsed.tab,
      filters: parsed.tab === "collections" ? initialFilters : parsed.filters,
      sortBy: parsed.tab === "works" ? parsed.sortBy : null,
      sortOrder: parsed.tab === "works" ? parsed.sortOrder : undefined,
      entityScope: parsed.tab === "people" || parsed.tab === "series" ? parsed.entityScope : null,
      entitySortBy: parsed.tab === "people" || parsed.tab === "series" ? parsed.entitySortBy : null,
      entitySortOrder: parsed.tab === "people" || parsed.tab === "series" ? parsed.entitySortOrder : undefined,
      collectionSortBy: parsed.tab === "collections" ? parsed.collectionSortBy : null,
      collectionSortOrder: parsed.tab === "collections" ? parsed.collectionSortOrder : undefined,
      searchMode: parsed.tab === "works" ? parsed.searchMode : null,
      versionScope: parsed.tab === "works" ? parsed.versionScope : "current",
      membershipShelf: parsed.tab === "collections" ? null : parsed.membershipShelf,
      saved: record.id,
    });
  }, [writeUrl]);

  // URL から開いた保存した検索 (サイドバー・deep link・戻るボタン) は、見える条件に 1 回
  // 展開する。画面の内容と操作部の表示が必ず一致する。
  const savedIdParam = urlParams.get("saved") || null;
  const appliedSavedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!savedIdParam) {
      appliedSavedRef.current = null;
      return;
    }
    if (appliedSavedRef.current === savedIdParam) return;
    if (!savedSearchesQuery.isSuccess) return;
    const record = savedSearches.find((item) => item.id === savedIdParam);
    appliedSavedRef.current = savedIdParam;
    // ほかで削除された。存在しない検索を強調せず印を外し、見ている結果はそのままにする。
    if (!record) writeUrl({ saved: null });
    else applySavedSearch(record);
  }, [applySavedSearch, savedIdParam, savedSearches, savedSearchesQuery.isSuccess, writeUrl]);

  // 描画をまたいで安定させ、一覧の描き直しのたびに新しい closure で memo 化した
  // カードが全部無効にならないようにする。
  const toggleVisibleWorkSelection = () => setSelectedWorks((current) => {
    if (allLoadedSelected) {
      const loaded = new Set(listedItems.map((work) => work.id));
      return current.filter((work) => !loaded.has(work.id));
    }
    const merged = new Map(current.map((work) => [work.id, work]));
    for (const work of listedItems) if (!merged.has(work.id)) merged.set(work.id, work);
    return [...merged.values()];
  });
  const toggleVisibleEntitySelection = () => setSelectedEntities((current) => {
    const visible = entityItemsRef.current;
    const visibleKeys = new Set(visible.map(entityKey));
    const allSelected = visible.length > 0 && visible.every((entity) => current.some((item) => entityKey(item) === entityKey(entity)));
    if (allSelected) return current.filter((item) => !visibleKeys.has(entityKey(item)));
    const merged = new Map(current.map((item) => [entityKey(item), item]));
    visible.forEach((entity) => merged.set(entityKey(entity), entity));
    return [...merged.values()];
  });
  const leaveSelection = () => { setSelectionMode(false); setSelectedWorks([]); setSelectedEntities([]); };
  const confirmRemove = () => modals.openConfirmModal({
    title: "選択した作品を棚から外しますか？",
    children: (
      <Stack gap="xs">
        <Text size="sm">
          次の{formatNumber(selectedWorks.length)}件を一覧から外します。保存した版・編集・コレクションの記録は残り、もう一度保存すると戻ります。
        </Text>
        <NamedWorkList works={selectedWorks} />
      </Stack>
    ),
    confirmProps: DANGER_CONFIRM, labels: { confirm: "外す", cancel: "キャンセル" },
    onConfirm: () => shelfRemoveMutation.mutate(selectedWorks),
  });
  // 読みかけから外す。端末の記録と棚の読書位置を消す。
  const forgetSelectedReading = async () => {
    let cleared = workSelectionCount;
    if (runtime) {
      try {
        cleared = await shelfClearReadingPositions(selectedWorks.map((work) => work.id));
      } catch (error) {
        notifications.show({ color: "red", title: "読みかけから外せません", message: errorMessage(error) });
        return;
      } finally {
        void invalidateShelf(queryClient);
      }
    }
    selectedWorks.forEach((work) => forgetReadingPositions(work.id));
    notifications.show({ color: "piep", message: `${formatNumber(cleared)}件を読みかけから外しました` });
    setSelectedWorks([]); setSelectionMode(false);
  };
  /**
   * 作者やシリーズの選択に対してできること。
   *
   * 監視の登録は、利用者が選んで押して頼んだのでここで行う。更新の画面が守る決まりは
   * 「勝手に登録するものはない」こと。EPUB の待ち行列へ送るときは、各 entity をその
   * 作品に解決する。名前の並びから作品の並びを作る手段はこれしかない。
   */
  const entitySelectionMutation = useMutation({
    mutationFn: async (action: "epub" | "watch" | "unwatch" | "archive") => {
      if (!runtime) return 0;
      if (action === "epub") {
        const ids: string[] = [];
        for (const entity of selectedEntities) {
          const params: SearchParams = {
            ...(entityKind === "person"
              ? { personSource: entity.source, personKey: entity.sourceKey }
              : { seriesSource: entity.source, seriesKey: entity.sourceKey }),
            limit: ENTITY_BULK_WORK_LIMIT,
            projection: "bulk",
            // シリーズは話数の順。保存した順に並べると、あとから拾った
            // 1話目が最後に来る本ができあがる。
            sortBy: entityKind === "series" ? "series_order" : "saved",
            sortOrder: "asc",
          };
          // 作品の ID で積む（書き出しは棚から読む）。
          // 多作の作者は一度の上限に収まらないので、続きがなくなるまで引く。
          let cursor: string | null = null;
          do {
            const result = await searchShelf({ ...params, cursor });
            ids.push(...result.items.map((item) => item.id));
            cursor = result.items.length ? result.nextCursor : null;
          } while (cursor);
        }
        const unique = [...new Set(ids)];
        addToEpubQueue(unique);
        return unique.length;
      }
      if (action === "archive") {
        const directory = await openSingleDialog({ directory: true, title: "アーカイブの書き出し先" });
        if (!directory) return 0;
        let written = 0;
        for (const entity of selectedEntities) {
          const name = entity.displayName || entity.sourceKey;
          // 作品だけを写した棚の部分写し（フォルダー一つ）。設定の復元から取り込める。
          await shelfExportEntityArchive(entityKind, entity.source, entity.sourceKey, directory, name);
          written += 1;
        }
        return written;
      }
      // すでにそうなっている相手には触らない。触れば「12件を更新監視に
      // 追加しました」が、実際に変わった数と食い違う。
      const targets = action === "watch" ? entitiesToWatch : entitiesToUnwatch;
      for (const entity of targets) {
        await upsertUpdateTarget({
          targetType: entityKind === "person" ? "author" : "series",
          source: entity.source,
          sourceKey: entity.sourceKey,
          displayName: entity.displayName,
          enabled: action === "watch",
          metadataJson: null,
        });
      }
      return targets.length;
    },
    onSuccess: (count, action) => {
      void invalidateShelf(queryClient);
      queryClient.invalidateQueries({ queryKey: ["update-targets"] });
      // 「監視中だけ」で絞り込んだ一覧は、絞り込み自体がこの印で決まっている。
      // 印だけ塗り替えると、名乗りと中身が食い違った行が残る。
      queryClient.invalidateQueries({ queryKey: ["library-entities"] });
      queryClient.invalidateQueries({ queryKey: ["library-entity-count"] });
      if (action === "archive" && count === 0) return;
      notifications.show({
        color: "green",
        message: action === "epub"
          ? `${formatNumber(count)}件の作品をEPUBキューに追加しました`
          : action === "archive"
            ? `${formatNumber(count)}件を書き出しました`
            : action === "watch"
              ? `${formatNumber(count)}件を更新監視に追加しました`
              : `${formatNumber(count)}件の更新監視を止めました`,
      });
    },
    onError: (error) => notifications.show({ color: "red", title: "一括操作に失敗しました", message: errorMessage(error) }),
  });

  // 作者とシリーズは SQLite で検索し、ページに分ける。dashboard の facet をブラウザーで
  // 絞ると上位 60 行しか見えず、大きなライブラリの大部分にこれらのタブから届かなかった。
  const entityKind = tab === "people" ? "person" : "series";
  // 作者とシリーズは offset でページに分けるので、番号のモードは作品と同じくここでも効く。
  // 以前はこの 2 つのタブで無視され、設定はページ番号なのに、理由の表示もなくスクロールで
  // 一覧が伸びていた。
  // `numberedPages` は使わない。あれは作品が関連度順かも見るが、この 2 つのタブに
  // その問いはない。
  const entityOffset = numberedPageEnabled ? (pageParam - 1) * pageSize : 0;
  // 作者とシリーズは作品のまとまりなので、引き出しは作品と同じ条件で絞る。条件を通る
  // 作品を持つ作者が現れ、件数はそのうち通る作品の数。組み直さず作品の引数から取るので、
  // 2 つのタブが同じ条件を別々に解釈しない。本文・並び順・ページは絞り込みではなく
  // 一覧のものなので、持ち込まない。
  const entityFilters = useMemo<SearchParams | null>(() => {
    const narrowed: SearchParams = {
      readingOnly: params.readingOnly,
      source: params.source,
      contentType: params.contentType,
      favorite: params.favorite,
      tagsInclude: params.tagsInclude,
      tagsExclude: params.tagsExclude,
      authorsInclude: params.authorsInclude,
      authorsExclude: params.authorsExclude,
      // 適用先のタグがあるときだけ意味を持ち、値は常にある。無条件に持ち込むと、下の判定で
      // すべての一覧が絞り込まれているように見える。
      tagFilterMode: params.tagsInclude ? params.tagFilterMode : null,
      minCharCount: params.minCharCount,
      maxCharCount: params.maxCharCount,
      minAssetCount: params.minAssetCount,
      maxAssetCount: params.maxAssetCount,
      minFileSizeBytes: params.minFileSizeBytes,
      maxFileSizeBytes: params.maxFileSizeBytes,
      assetFilter: params.assetFilter,
      seriesFilter: params.seriesFilter,
      seriesKey: params.seriesKey,
      seriesSource: params.seriesSource,
      revisionFilter: params.revisionFilter,
      acquisitionFilter: params.acquisitionFilter,
      editFilter: params.editFilter,
      coverFilter: params.coverFilter,
      dateField: params.dateField,
      dateFrom: params.dateFrom,
      dateTo: params.dateTo,
      watchFilter: params.watchFilter,
    };
    return Object.values(narrowed).some((value) => value !== null && value !== undefined) ? narrowed : null;
  }, [params]);
  // 集計は棚の側が条件ごとに覚えているので、ページをめくる・件数を聞くたびに集め直さない。
  // モードは、そこから出る offset だけでなくキーにも含める。スクロールと 1 ページ目は
  // どちらも offset 0 から始まるので、2 つのモードがキャッシュの項目を共有し、長く
  // スクロールした後でページ番号に切り替えると、最初の pageSize 件ではなく積み上がった
  // 全ページが「1 ページ目」として描かれていた。
  const entities = useInfiniteQuery({
    ...boundedInfiniteListOptions,
    queryKey: ["library-entities", entityKind, searchText, pageSize, entityOffset, numberedPageEnabled, entityFilters, entitySortBy, entitySortOrder, entityScopeParam],
    queryFn: ({ pageParam }) => searchShelfEntities(entityKind, searchText || null, pageSize, pageParam, entityFilters, entitySortBy, entitySortOrder, entityScopeParam)
      .then((page) => page.items),
    initialPageParam: entityOffset,
    getNextPageParam: (lastPage, _allPages, lastPageParam) => lastPage.length < pageSize
      ? undefined
      : lastPageParam + lastPage.length,
    placeholderData: keepPreviousData,
    enabled: tab === "people" || tab === "series",
    retry: (failures, error) => !(error instanceof ShelfUnsupportedError) && failures < 2,
  });
  // ページをめくるたびではなく条件の組ごとに、同じまとまりを 1 回数える。開いていないタブの
  // 数は、見ている一覧が出てから聞く。先に聞くと、一覧の問い合わせがその後ろに並ぶ。
  const listSettled = tab === "collections"
    || (tab === "works" ? !listing.isFetching : !entities.isFetching);
  const countScope = (kind: "person" | "series"): EntityFacetScope | null => {
    const scope: EntityFacetScope = {
      watch: entityScope.watch,
      minWorkCount: entityScope.minWorkCount === "" || entityScope.minWorkCount <= 1 ? null : entityScope.minWorkCount,
      concluded: kind === "series" ? entityScope.concluded : null,
    };
    return scope.watch || scope.minWorkCount || scope.concluded !== null ? scope : null;
  };
  const entityCountOptions = (kind: "person" | "series", scope: EntityFacetScope | null, open: boolean) => ({
    queryKey: ["library-entity-count", kind, searchText, entityFilters, scope],
    queryFn: () => searchShelfEntities(kind, searchText || null, 1, 0, entityFilters, "work_count", "desc", scope).then((page) => page.total),
    enabled: open || listSettled,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: (failures: number, error: Error) => !(error instanceof ShelfUnsupportedError) && failures < 2,
  });
  const personCount = useQuery(entityCountOptions("person", countScope("person"), tab === "people"));
  const seriesCount = useQuery(entityCountOptions("series", countScope("series"), tab === "series"));
  const entityTotal = tab === "series" ? seriesCount : personCount;
  const { sortBy: _sort, sortOrder: _order, offset: _offset, ...workCountParams } = params;
  const workCount = useQuery({
    queryKey: ["library-work-count", workCountParams],
    queryFn: () => searchShelf({ ...params, limit: 1, offset: null, cursor: null }).then((page) => page.totalEstimate ?? null),
    enabled: tab !== "works" && listSettled,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  });
  const collectionList = useQuery({ ...workCollectionsQueryOptions(), enabled: tab === "collections" || listSettled });
  /**
   * 一覧からその場で追いかける・止める。
   *
   * 「止める」は登録を消すのではなく停止にする。消してしまうと、また追い
   * かけたくなったときに一から登録し直しになり、いつから見ていたかも消える。
   */
  const watchToggleMutation = useMutation({
    mutationFn: async ({ entity, next }: { entity: EntityFacet; next: boolean }) => {
      if (!runtime) return;
      await upsertUpdateTarget({
        targetType: entityKind === "person" ? "author" : "series",
        source: entity.source,
        sourceKey: entity.sourceKey,
        displayName: entity.displayName,
        enabled: next,
        metadataJson: null,
      });
    },
    onSuccess: (_result, input) => {
      void invalidateShelf(queryClient);
      queryClient.invalidateQueries({ queryKey: ["update-targets"] });
      queryClient.invalidateQueries({ queryKey: ["library-entities"] });
      queryClient.invalidateQueries({ queryKey: ["library-entity-count"] });
      notifications.show({
        color: input.next ? "piep" : "gray",
        message: `${input.entity.displayName}の更新監視を${input.next ? "開始しました" : "止めました"}`,
      });
    },
    onError: (error) => notifications.show({ color: "red", title: "更新監視を変更できません", message: errorMessage(error) }),
  });
  const toggleEntityWatch = useCallback((entity: EntityFacet, next: boolean) => watchToggleMutation.mutate({ entity, next }), [watchToggleMutation]);
  // 棚の行は監視の登録を自分で持っている。プレビューの見本は持たない。
  const entityWatchState = useCallback((entity: { source: string; sourceKey: string }) => (entity as Partial<ShelfEntityFacet>).watch ?? null, []);

  // 押す前に分かっていることは、押す前に言う。
  const entitiesToWatch = useMemo(() => selectedEntities.filter((entity) => entityWatchState(entity) !== "watching"), [entityWatchState, selectedEntities]);
  const entitiesToUnwatch = useMemo(() => selectedEntities.filter((entity) => entityWatchState(entity) === "watching"), [entityWatchState, selectedEntities]);
  const selectedEntityWorkCount = useMemo(() => selectedEntities.reduce((total, entity) => total + entity.count, 0), [selectedEntities]);

  const entityItems = useMemo(() => {
    const seen = new Set<string>();
    return entities.data?.pages.flatMap((page) => page.filter((entity) => {
      const identity = `${entity.source}\0${entity.sourceKey}`;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    })) ?? [];
  }, [entities.data?.pages]);
  entityItemsRef.current = entityItems;
  // `entityItems` を直接見る。ref はレンダー中に代入してもレンダーを起こさない
  // ので、この判定を ref の代入より前に書いていたときは常に前回の一覧を指して
  // いた。「さらに読み込む」で行が増えても、ボタンは「表示中を解除」のまま
  // 残っていた（押したときの動作だけは、ハンドラが読み直すので正しかった）。
  const allVisibleEntitiesSelected = entityItems.length > 0
    && entityItems.every((entity) => selectedEntityKeys.has(entityKey(entity)));
  const allVisibleSelected = tab === "works" ? allLoadedSelected : allVisibleEntitiesSelected;
  const entitiesAtCacheLimit = pagingMode !== "pages"
    && (entities.data?.pages.length ?? 0) >= INFINITE_LIST_MAX_PAGES
    && Boolean(entities.hasNextPage);

  // 動かすのはこの 1 回だけ。指定したページの行が届いたら行う。layout effect なので、
  // 1 フレーム後ではなく新しい行が描かれるのと同じフレームになる。
  const showingRequestedPage = tab === "works"
    ? !listing.isPlaceholderData && !listing.isFetching
    : tab === "people" || tab === "series"
      ? !entities.isPlaceholderData && !entities.isFetching
      : true;
  // `pageParam` は、落ち着いたかの flag とともに依存に入れる。キャッシュ済みのページは
  // 要求したのと同じ描画で落ち着くので flag が変わらず、flag だけを見る effect は走らない。
  const listIdentity = `${tab}\0${urlParams.toString()}`;
  const scrollListToTop = useCallback(() => scrollViewportToTop(document.getElementById("main-content")), []);
  useSpendPendingPageScroll(pageScroll, showingRequestedPage, listIdentity, scrollListToTop);

  usePageAssist("library-search", "ライブラリで使えるAIの手伝い", tab === "works" ? [{
    id: "search_interpretation",
    label: "言葉で探す",
    description: "書いた文を意味検索へ渡します。AIによる条件の言い換えも選べます",
    enabled: Boolean(semanticCapability.data?.semanticEnabled),
    unavailableReason: "作品単位の意味検索を有効にすると使えます",
    onSelect: searchAssist.open,
    badge: semanticCapability.data?.semanticPendingWorks
      ? `${formatNumber(semanticCapability.data.semanticPendingWorks)}件未反映`
      : undefined,
  }] : [], tab === "works");

  const worksShown = tab === "works"
    ? totalCount ?? (listing.isLoading || listing.error ? null : listedItems.length)
    : workCount.data ?? null;
  const countText = (count: number | null | undefined, more = false) => count === null || count === undefined ? "" : `${formatNumber(count)}${more ? "以上" : ""}`;
  // 数が取れなくても、見えている一覧の数は言える。
  const entityCountText = (kind: LibraryTab, count: number | undefined) =>
    count === undefined && tab === kind && !entities.isLoading && !entities.error
      ? countText(entityItems.length, Boolean(entities.hasNextPage))
      : countText(count);
  const tabCounts: Record<LibraryTab, string> = {
    works: countText(worksShown, tab === "works" && totalCount === null && Boolean(listing.hasNextPage)),
    people: entityCountText("people", personCount.data),
    series: entityCountText("series", seriesCount.data),
    collections: countText(collectionList.data ? filterCollections(collectionList.data, searchText).length : null),
  };

  const activeConditions: ActiveCondition[] = tab === "collections" ? [] : [
    ...(tab === "works" && versionScope === "all" ? [{ label: "検索対象: 過去版も", onRemove: () => writeUrl({ versionScope: "current" }) }] : []),
    ...filters.sources.map((source) => ({ label: source, onRemove: () => setFilters({ ...filters, sources: filters.sources.filter((item) => item !== source) }) })),
    ...(filters.contentType ? [{ label: `種別: ${contentTypeLabel(filters.contentType)}`, onRemove: () => setFilters({ ...filters, contentType: null }) }] : []),
    ...(filters.favorite ? [{ label: "お気に入り", onRemove: () => setFilters({ ...filters, favorite: false }) }] : []),
    ...(filters.readingOnly ? [{ label: "読みかけ", onRemove: () => setFilters({ ...filters, readingOnly: false }) }] : []),
    ...(filters.excludeFavorite ? [{ label: "お気に入り以外", onRemove: () => setFilters({ ...filters, excludeFavorite: false }) }] : []),
    ...(filters.watch ? [{ label: filters.watch === "watched" ? "更新監視中" : "未監視", onRemove: () => setFilters({ ...filters, watch: null }) }] : []),
    ...filters.authorsInclude.map((author) => ({ label: `作者: ${author}`, onRemove: () => setFilters({ ...filters, authorsInclude: filters.authorsInclude.filter((item) => item !== author) }) })),
    ...filters.authorsExclude.map((author) => ({ label: `除外 作者: ${author}`, exclude: true, onRemove: () => setFilters({ ...filters, authorsExclude: filters.authorsExclude.filter((item) => item !== author) }) })),
    ...filters.tagsInclude.map((tag) => ({ label: `#${tag}`, onRemove: () => setFilters({ ...filters, tagsInclude: filters.tagsInclude.filter((item) => item !== tag) }) })),
    ...filters.tagsExclude.map((tag) => ({ label: `除外 #${tag}`, exclude: true, onRemove: () => setFilters({ ...filters, tagsExclude: filters.tagsExclude.filter((item) => item !== tag) }) })),
    ...(filters.seriesKey ? [{ label: `シリーズ: ${filters.seriesLabel || filters.seriesKey}`, onRemove: () => setFilters({ ...filters, seriesKey: null, seriesSource: null, seriesLabel: "" }) }] : []),
    ...(filters.seriesFilter ? [{ label: seriesFilterName(filters.seriesFilter), onRemove: () => setFilters({ ...filters, seriesFilter: null }) }] : []),
    ...(filters.assetFilter ? [{ label: assetFilterName(filters.assetFilter), onRemove: () => setFilters({ ...filters, assetFilter: null }) }] : []),
    ...(filters.revisionFilter ? [{ label: revisionFilterName(filters.revisionFilter), onRemove: () => setFilters({ ...filters, revisionFilter: null }) }] : []),
    ...(filters.acquisitionFilter ? [{ label: acquisitionFilterName(filters.acquisitionFilter), onRemove: () => setFilters({ ...filters, acquisitionFilter: null }) }] : []),
    ...(filters.editFilter ? [{ label: editFilterName(filters.editFilter), onRemove: () => setFilters({ ...filters, editFilter: null }) }] : []),
    ...(filters.coverFilter ? [{ label: coverFilterName(filters.coverFilter), onRemove: () => setFilters({ ...filters, coverFilter: null }) }] : []),
    ...(filters.minChars !== "" ? [{ label: `${formatNumber(Number(filters.minChars))}文字以上`, onRemove: () => setFilters({ ...filters, minChars: "" }) }] : []),
    ...(filters.maxChars !== "" ? [{ label: `${formatNumber(Number(filters.maxChars))}文字以下`, onRemove: () => setFilters({ ...filters, maxChars: "" }) }] : []),
    ...(filters.minAssets !== "" ? [{ label: `添付${formatNumber(Number(filters.minAssets))}件以上`, onRemove: () => setFilters({ ...filters, minAssets: "" }) }] : []),
    ...(filters.maxAssets !== "" ? [{ label: `添付${formatNumber(Number(filters.maxAssets))}件以下`, onRemove: () => setFilters({ ...filters, maxAssets: "" }) }] : []),
    ...(filters.minSizeMb !== "" ? [{ label: `容量${formatNumber(Number(filters.minSizeMb))} MB以上`, onRemove: () => setFilters({ ...filters, minSizeMb: "" }) }] : []),
    ...(filters.maxSizeMb !== "" ? [{ label: `容量${formatNumber(Number(filters.maxSizeMb))} MB以下`, onRemove: () => setFilters({ ...filters, maxSizeMb: "" }) }] : []),
    ...((filters.dateFrom || filters.dateTo) ? [{ label: `${dateFieldName(filters.dateField)}: ${filters.dateFrom || "指定なし"}〜${filters.dateTo || "指定なし"}`, onRemove: () => setFilters({ ...filters, dateFrom: "", dateTo: "" }) }] : []),
    ...(tab !== "works" && entityScope.watch ? [{ label: entityScope.watch === "watched" ? "監視中" : entityScope.watch === "paused" ? "停止中" : "未登録", onRemove: () => setEntityScope({ ...entityScope, watch: null }) }] : []),
    ...(tab !== "works" && entityScope.minWorkCount !== "" && entityScope.minWorkCount > 1 ? [{ label: `${entityScope.minWorkCount}作品以上`, onRemove: () => setEntityScope({ ...entityScope, minWorkCount: "" }) }] : []),
    ...(tab === "series" && entityScope.concluded !== null ? [{ label: entityScope.concluded ? "完結" : "連載中", onRemove: () => setEntityScope({ ...entityScope, concluded: null }) }] : []),
  ].map((condition) => ({ key: condition.label, ...condition }));

  return (
    <div className="page page--contained library-page">
      <VisuallyHidden component="h1">ライブラリ</VisuallyHidden>
      {/* 一段目は何を見るか（検索と条件）、二段目はどう見るか（タブ・並び・見せ方）。
          どちらの段も、どのタブでも同じ所に同じ高さで出したままにする。タブは同じ画面の
          切り替えなので、押した瞬間に下のものが動いてはいけない。 */}
      <div className="library-head">
      <div className="library-toolbar">
        <LibraryShelfMenu />
        <Box className="library-toolbar__search">
          <LibrarySearch
            value={query}
            onChange={onQueryChange}
            versionScope={versionScope}
            method={tab === "works" ? resolvedSearchMode : undefined}
            onMethodChange={(mode) => writeUrl({ searchMode: mode })}
            searchHint={tab === "works" ? undefined : tab === "people" ? "作者を検索" : tab === "series" ? "シリーズを検索" : "コレクションの名前と説明を検索"}
            conditions={activeConditions}
            onClearConditions={() => writeUrl({ filters: initialFilters, entityScope: initialEntityScope, versionScope: "current" })}
            interpretation={tab === "works" && searchText && searchMeta?.explanations?.length ? <SearchInterpretation meta={searchMeta} /> : null}
          />
        </Box>
            <span className="library-toolbar__slot" data-inactive={tab === "collections" || undefined} inert={tab === "collections" || undefined} aria-hidden={tab === "collections" || undefined}>
              <Tooltip label="詳細フィルター">
                <Indicator label={activeFilterCount} size={16} disabled={!activeFilterCount}>
                  <Button variant="default" leftSection={<Icons.filter size={IconSize.action} />} onClick={filterDrawer.open}>絞り込み</Button>
                </Indicator>
              </Tooltip>
            </span>
            <span className="library-toolbar__slot"><Menu position="bottom-end" width={280} withinPortal>
              <Menu.Target><Tooltip label="保存した検索"><ActionIcon variant="default" size={36} aria-label="保存した検索"><Icons.saveSearch size={IconSize.action} /></ActionIcon></Tooltip></Menu.Target>
              <Menu.Dropdown>
                <Menu.Item leftSection={<Icons.saveSearch size={IconSize.menu} />} onClick={saveCurrentSearch}>現在の検索条件を保存</Menu.Item>
                {savedSearches.length > 0 && <>
                  <Menu.Divider />
                  <Menu.Label>保存した検索</Menu.Label>
                  {savedSearches.map((saved) => (
                    <Menu.Item key={saved.id} leftSection={<Icons.search size={IconSize.menu} />} onClick={() => applySavedSearch(saved)}>
                      <Text size="sm" className="line-clamp-1">{saved.name}</Text>
                    </Menu.Item>
                  ))}
                  <Menu.Divider />
                  <Menu.Item leftSection={<Icons.delete size={IconSize.menu} />} onClick={() => openManageSavedSearches(savedSearches, (id) => deleteSavedMutation.mutate(id))}>
                    保存した検索を整理…
                  </Menu.Item>
                </>}
              </Menu.Dropdown>
            </Menu></span>
      </div>

      <div className="library-view-row">
        <Tabs contentSelector=".library-results" value={tab} onChange={(value) => setTab((value as LibraryTab) ?? "works")}>
          <Tabs.List>
            {LIBRARY_TABS.map(({ value, label }) => (
              <Tabs.Tab key={value} value={value}>
                <span className="library-tab">{label}<span className="library-tab__count">{tabCounts[value]}</span></span>
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </Tabs>
        <div className="library-view-row__controls">
          <div ref={setCollectionTools} className="library-view-row__extra" />
          {/* 読み込み方は一覧の上で変えられるようにする。下に置くと、行が増え続けて届かない。 */}
          <PagingModeToggle scope={pagingScope} />
          {/* 場所は変えず、中身だけ差し替える。タブを切り替えるたびに
              ツールバーの部品が動くのが、いちばん目に障る。 */}
          <Select
            value={tab === "works"
              ? sortChoice(sortBy, sortOrder)
              : tab === "collections"
                ? sortChoice(collectionSortBy, collectionSortOrder)
                : sortChoice(entitySortBy, entitySortOrder)}
            onChange={(value) => {
              const choice = parseSortChoice(value);
              if (!choice) return;
              if (tab === "works") setSortBy(parseSortBy(choice.key), choice.order);
              else if (tab === "collections") setCollectionSortBy(parseCollectionSortBy(choice.key), choice.order);
              else setEntitySortBy(parseEntitySortBy(choice.key), choice.order);
            }}
            data={tab === "works" ? (searchText ? SEARCH_SORT_OPTIONS : WORK_SORT_OPTIONS) : tab === "collections" ? COLLECTION_SORT_OPTIONS : ENTITY_SORT_OPTIONS}
            allowDeselect={false}
            maxDropdownHeight={360}
            leftSection={<Icons.sort size={IconSize.menu} />}
            className="library-toolbar__sort"
            aria-label="並び順"
          />
          <div className="library-view-row__last">
            {/* 表示形式が効くのは作品の一覧だけで、作者とシリーズの一覧は押しても
                形が変わらない。消すと残りの部品が横へ寄り、タブを移るたび同じ
                押しボタンを目で探し直すことになるので、場所は残す。 */}
            <span className="library-toolbar__slot" data-inactive={tab !== "works" || undefined} inert={tab !== "works" || undefined} aria-hidden={tab !== "works" || undefined}><SegmentedControl
              className="view-mode-switch"
              value={view}
              onChange={(value) => setView(parseViewMode(value))}
              data={[{ value: "gallery", label: <Tooltip label="ギャラリー"><Icons.viewGrid size={IconSize.menu} aria-label="ギャラリー表示" /></Tooltip> }, { value: "compact", label: <Tooltip label="リスト"><Icons.viewList size={IconSize.menu} aria-label="リスト表示" /></Tooltip> }]}
              aria-label="表示形式"
            /></span>
            <span className="library-toolbar__slot" data-inactive={tab === "collections" || undefined} inert={tab === "collections" || undefined} aria-hidden={tab === "collections" || undefined}>
              <Button variant="default" className="library-view-row__select" aria-label={selectionMode ? "複数選択を終了" : "複数選択"} aria-pressed={selectionMode} leftSection={<Icons.select size={IconSize.menu} />} onClick={() => { if (selectionMode) leaveSelection(); else setSelectionMode(true); }}>選択</Button>
            </span>
            <div ref={setCollectionCreate} className="library-view-row__create" />
          </div>
        </div>
      </div>

      </div>

      <div className="library-results">
        {tab === "collections" ? <CollectionsPanel query={searchText} sortBy={collectionSortBy} sortOrder={collectionSortOrder} toolsSlot={collectionTools} createSlot={collectionCreate} /> : <>

        {pageLimitNotice && (
          <Alert color="yellow" title="ページ番号を調整しました" role="status" mb="md">
            負荷を抑えるため、直接開けるのは{maxDirectPage}ページ目までです。それより先は「自動」で続きを読み込むか、検索・絞り込みで対象を狭めてください。
          </Alert>
        )}

        {/* 「作成中」と「そもそも作っていない」を、同じ一文で済ませない。
            待てば終わるのか、自分で始めないと何も起きないのかは、利用者が
            次に取る行動を変える。 */}
        {semanticIntent && searchMeta?.semanticIndexComplete === false && (
          semanticCapability.data?.semanticEnabled === false ? (
            <Alert color="yellow" title="作品単位の意味検索が無効です" role="status" mb="md">
              いまは字面の一致だけで探しています。設定の「作品単位の意味検索」を有効にすると、
              意味の近さでも探せるようになります。
            </Alert>
          ) : (
            <Alert color="yellow" title="意味検索の索引を作成中です" role="status" mb="md">
              まだ作品の一部だけが対象です。
              {semanticCapability.data
                ? `${formatNumber(semanticCapability.data.semanticIndexedWorks)} / ${formatNumber(semanticCapability.data.totalWorks)}作品まで進んでいます。`
                : ""}
              設定の「作品単位の意味検索」で構築状況を確認できます。
            </Alert>
          )
        )}

        {tab === "works" && semanticIntent && searchText && searchMeta?.engine === "semantic-work-local" && (
          <Group gap="xs" mb="sm">
            <Text size="xs" c="dimmed">意味検索は作品全体の傾向から候補を探します。題名や本文の語句を覚えている場合は、全文検索も試してください。</Text>
            <Button size="compact-xs" variant="subtle" onClick={() => writeUrl({ searchMode: null })}>同じ語で全文検索</Button>
          </Group>
        )}

        {tab === "works" ? (
          listing.isLoading ? <LoadingState label="ライブラリを検索しています" /> : listing.error ? <ErrorState error={listing.error} retry={() => listing.refetch()} /> : listedItems.length ? (
            <>
              <VirtualizedWorkList items={listedItems} view={view} selectionMode={selectionMode} selected={selectedWorkIds} onSelect={toggleWorkSelected} revisedIds={pendingRevisionIds} />
              <ListPager
                scope={pagingScope}
                hasNext={Boolean(listing.hasNextPage) && !worksAtCacheLimit}
                loading={listing.isFetchingNextPage || listing.isFetching}
                loaded={listedItems.length}
                total={totalCount}
                onLoad={() => listing.fetchNextPage()}
                endMessage={worksAtCacheLimit
                  ? sortBy === "relevance"
                    ? `メモリ使用量を抑えるため${formatNumber(listedItems.length)}件で停止しました。検索条件を絞ると続きへ到達できます。`
                    : `メモリ使用量を抑えるため${formatNumber(listedItems.length)}件で停止しました。「ページ番号」に切り替えると続きへ移動できます。`
                  : undefined}
                pages={{
                  current: pageParam,
                  size: pageSize,
                  onGoTo: setPage,
                  maxDirectPage,
                  limitNotice: pageLimitNotice,
                  unavailableReason: sortBy === "relevance"
                    ? "関連度順はページ番号で移動できません。並び順を選ぶとページ番号が使えます。"
                    : null,
                }}
              />
            </>
          ) : <EmptyState icon={Icons.search} title="一致する作品がありません" description="検索語やフィルターを減らすか、新しい作品を保存してください。" action={<Button variant="light" onClick={() => { onQueryChange(""); writeUrl({ q: "", filters: initialFilters }); }}>検索をリセット</Button>} />
        ) : entities.isLoading ? <LoadingState /> : entities.error ? <ErrorState error={entities.error} retry={() => entities.refetch()} /> : entityItems.length ? (
          <>
            <VirtualizedEntityGrid
              items={entityItems}
              kind={entityKind}
              selectionMode={selectionMode}
              selected={selectedEntityKeys}
              onSelect={toggleEntity}
              watchState={entityWatchState}
              onToggleWatch={toggleEntityWatch}
            />
            <ListPager
              scope={pagingScope}
              hasNext={Boolean(entities.hasNextPage) && !entitiesAtCacheLimit}
              loading={entities.isFetchingNextPage || entities.isFetching}
              loaded={entityItems.length}
              total={entityTotal.data ?? null}
              onLoad={() => entities.fetchNextPage()}
              endMessage={entitiesAtCacheLimit ? `メモリ使用量を抑えるため${formatNumber(entityItems.length)}件で停止しました。「ページ番号」に切り替えると続きへ移動できます。` : undefined}
              pages={{ current: pageParam, size: pageSize, onGoTo: setPage, maxDirectPage, limitNotice: pageLimitNotice }}
            />
          </>
        ) : <EmptyState icon={Icons.people} title="一致する項目がありません" description="名前を変えて検索してください。" />}
        </>}
      </div>

      <Modal
        opened={filterOpened}
        onClose={filterDrawer.close}
        title={(
          <span className="filter-spotlight__title">
            <Icons.filter size={IconSize.nav} aria-hidden />
            <span>詳細フィルター</span>
            <span className="filter-spotlight__title-note" aria-hidden>条件を組み合わせて作品を絞り込む</span>
          </span>
        )}
        centered
        size="min(960px, calc(100vw - 32px))"
        xOffset={12}
        yOffset={12}
        closeButtonProps={{ "aria-label": "閉じる" }}
        classNames={{ content: "filter-spotlight", body: "filter-spotlight__body", header: "filter-spotlight__header" }}
      >
        <FilterForm
          value={filters}
          scope={entityScope}
          versionScope={versionScope}
          tab={tab}
          authors={facets.data?.authors ?? []}
          tags={facets.data?.tags ?? []}
          contentTypes={facets.data?.contentTypes.map((item) => ({ value: item.name, label: `${contentTypeLabel(item.name)} (${formatNumber(item.count)})` })) ?? []}
          onApply={(nextFilters, nextScope, nextVersionScope) => { writeUrl({ filters: nextFilters, entityScope: nextScope, versionScope: nextVersionScope }); filterDrawer.close(); }}
        />
      </Modal>

      {/* 選択バーが出ている間は持ち上げ、2 つが重ならないようにする。 */}
      <ScrollToTop offsetBottom={selectionMode ? 104 : undefined} />

      <AddToCollectionModal opened={collectOpened} onClose={collectModal.close} works={selectedWorks.map((work) => ({ source: work.source, sourceId: work.sourceId }))} />
      <SearchAssistModal
        opened={searchAssistOpened}
        onClose={searchAssist.close}
        onApply={(intent) => {
          // 既存の絞り込みと AI の提案は別の条件。1 つの tagMode では OR の組を 2 つ表せないので、
          // 利用者の絞り込みを黙って広げたり狭めたりする結合は断る。
          const aiIncludes = [...new Set(intent.includeTags)];
          const aiExcludes = [...new Set(intent.excludeTags)];
          const aiTagMode = intent.includeTagMode === "or" ? "or" : "and";
          if (aiIncludes.length && filters.tagsInclude.length &&
            (filters.tagMode !== "and" || aiTagMode !== "and")) {
            notifications.show({
              color: "red",
              title: "検索条件を適用できません",
              message: "いま指定しているタグの条件と「どれかを含む」の条件は、一緒には使えません。先にいまのタグの条件を外してください。",
            });
            return false;
          }
          const tagsInclude = [...new Set([...filters.tagsInclude, ...aiIncludes])];
          const tagsExclude = [...new Set([...filters.tagsExclude, ...aiExcludes])];
          const includeSet = new Set(tagsInclude);
          const conflicts = tagsExclude.filter((tag) => includeSet.has(tag));
          if (conflicts.length) {
            notifications.show({
              color: "red",
              title: "検索条件が競合しています",
              message: `含めるタグと除外タグの両方に指定されています: ${conflicts.join("、")}`,
            });
            return false;
          }
          writeUrl({
            q: intent.query,
            searchMode: "semantic",
            versionScope: "current",
            filters: {
              ...filters,
              tagsInclude,
              tagsExclude,
              tagMode: aiIncludes.length && !filters.tagsInclude.length ? aiTagMode : filters.tagMode,
            },
          });
        }}
      />
      {/* コレクションのタブは束そのものが単位なので、作品の複数選択は出さない。 */}
      {selectionMode && tab !== "collections" && (
        <Paper className="selection-bar" shadow="xl" withBorder p="sm" role="region" aria-label="複数選択の操作">
          <div className="selection-bar__inner">
            <Group gap="sm" wrap="nowrap" className="selection-bar__summary">
              <div className="selection-bar__count" data-empty={!selectionCount || undefined}>
                <Icons.confirm size={IconSize.action} strokeWidth={2.6} aria-hidden />
                <Text fw={750}>{formatNumber(selectionCount)}{tab === "people" ? "人" : "件"}</Text>
                {/* 束ねを選ぶことは、その下の作品を選ぶこと。EPUBへ何冊
                    飛ぶのかは、押す前に分かっていなければならない。 */}
                <Text size="xs" c="dimmed">選択中{tab !== "works" && selectionCount > 0 ? ` · 作品 ${formatNumber(selectedEntityWorkCount)}件` : ""}</Text>
              </div>
              <Button variant="subtle" size="compact-sm" onClick={tab === "works" ? toggleVisibleWorkSelection : toggleVisibleEntitySelection}>{allVisibleSelected ? "表示中を解除" : "表示中をすべて選択"}</Button>
              {selectionCount > 0 && <Button variant="subtle" color="gray" size="compact-sm" onClick={() => { setSelectedWorks([]); setSelectedEntities([]); }}>すべて解除</Button>}
            </Group>
            <Group gap="xs" wrap="nowrap" className="selection-bar__actions">
              {tab === "works" ? (
                <>
                  {/* 束ねる操作は、束の画面ではなく棚の側に置く。カードを
                      見ながら選び、そのまままとめられるのが要点で、
                      「入れたい作品の題名を思い出す」を要求しない。 */}
                  <Button size="sm" variant="light" leftSection={<Icons.collection size={IconSize.menu} />} disabled={!workSelectionCount} onClick={collectModal.open}>コレクション</Button>
                  <Button size="sm" variant="light" leftSection={<Icons.epubAdd size={IconSize.menu} />} disabled={!workSelectionCount} onClick={() => { addToEpubQueue(selectedWorks.map((work) => work.id)); notifications.show({ color: "green", message: `${workSelectionCount}件をEPUBキューに追加しました` }); }}>EPUB</Button>
                  <Menu position="top-end"><Menu.Target><Button size="sm" variant="default" rightSection={<Icons.more size={IconSize.menu} />} disabled={!workSelectionCount}>その他</Button></Menu.Target><Menu.Dropdown><Menu.Item leftSection={<Icons.favorite size={IconSize.menu} />} onClick={() => selectionMutation.mutate({ action: "favorite" })}>お気に入りに追加</Menu.Item><Menu.Item leftSection={<Icons.watch size={IconSize.menu} />} onClick={() => selectionMutation.mutate({ action: "watch" })}>更新監視をオンにする</Menu.Item>{/* 追加できて解除できないのは片手落ちだった。 */}<Menu.Item leftSection={<Icons.pause size={IconSize.menu} />} onClick={() => selectionMutation.mutate({ action: "unwatch" })}>更新監視を止める</Menu.Item>{/* 読みかけの棚から降ろす口が、作品を消すことしか無かった。
                      途中でやめた作品が、いつまでも棚に積まれ続けていた。 */}
                  {shelfParam === "reading" && <Menu.Item leftSection={<Icons.read size={IconSize.menu} />} onClick={() => { void forgetSelectedReading(); }}>読みかけから外す</Menu.Item>}<Menu.Divider /><Menu.Item color="red" leftSection={<Icons.delete size={IconSize.menu} />} onClick={confirmRemove}>棚から外す</Menu.Item></Menu.Dropdown></Menu>
                </>
              ) : (
                <>
                  {/* このタブの主役は監視。件数はボタン自身が名乗る - 「12件を
                      追加しました」が実際は9件だった、を無くす。 */}
                  <Tooltip label={selectedEntities.length && !entitiesToWatch.length ? `選んだ${formatNumber(selectedEntities.length)}件はすべて監視中です` : "選んだ相手の新作を追いかけます"}>
                    <Button
                      size="sm"
                      leftSection={<Icons.watch size={IconSize.menu} />}
                      disabled={!entitiesToWatch.length}
                      loading={entitySelectionMutation.isPending && entitySelectionMutation.variables === "watch"}
                      onClick={() => entitySelectionMutation.mutate("watch")}
                    >
                      {entitiesToWatch.length ? `${formatNumber(entitiesToWatch.length)}件を更新監視` : "更新監視"}
                    </Button>
                  </Tooltip>
                  <Button size="sm" variant="light" leftSection={<Icons.epubAdd size={IconSize.menu} />} disabled={!selectedEntities.length || entitySelectionMutation.isPending} loading={entitySelectionMutation.isPending && entitySelectionMutation.variables === "epub"} onClick={() => entitySelectionMutation.mutate("epub")}>EPUB</Button>
                  <Menu position="top-end">
                    <Menu.Target><Button size="sm" variant="default" rightSection={<Icons.more size={IconSize.menu} />} disabled={!selectedEntities.length}>その他</Button></Menu.Target>
                    <Menu.Dropdown>
                      <Menu.Item leftSection={<Icons.pause size={IconSize.menu} />} disabled={!entitiesToUnwatch.length} onClick={() => entitySelectionMutation.mutate("unwatch")}>
                        {entitiesToUnwatch.length ? `${formatNumber(entitiesToUnwatch.length)}件の更新監視を止める` : "更新監視を止める"}
                      </Menu.Item>
                      <Menu.Divider />
                      <Menu.Item leftSection={<Icons.archive size={IconSize.menu} />} onClick={() => entitySelectionMutation.mutate("archive")}>アーカイブを書き出す</Menu.Item>
                    </Menu.Dropdown>
                  </Menu>
                </>
              )}
              <Divider orientation="vertical" h={26} mx={2} />
              <Tooltip label="複数選択を終了"><ActionIcon variant="subtle" color="gray" aria-label="複数選択を終了" onClick={leaveSelection}><Icons.cancel size={IconSize.nav} /></ActionIcon></Tooltip>
            </Group>
          </div>
        </Paper>
      )}
    </div>
  );
}

/**
 * 検索がどう解釈されたかを 1 行で示す。
 *
 * 以前は結果の上の全幅の alert で、検索のたびに作品が画面の下へ押し出されていた。
 * ざっと読む価値があるのは 1 行目で、残りは結果が思ったものと違うときに 1 回押せば読める。
 */
function SearchInterpretation({ meta }: { meta: SearchResult["searchMeta"] }) {
  const explanations = meta.explanations ?? [];
  const [first, ...rest] = explanations;
  const strict = meta.exactEntity?.strict;
  const summary = (
    <Badge
      size="sm"
      variant="light"
      color={strict ? "piep" : "gray"}
      leftSection={<Icons.search size={IconSize.inline} />}
      className="search-interpretation"
      style={{ cursor: rest.length ? "pointer" : "default", textTransform: "none" }}
    >
      {first}
      {rest.length > 0 ? ` +${rest.length}` : ""}
    </Badge>
  );
  if (rest.length === 0) return <Tooltip label={first} multiline w={280}>{summary}</Tooltip>;
  return (
    <Popover width={340} position="bottom-start" withArrow shadow="md">
      <Popover.Target>
        <UnstyledButton aria-label={`この検索の解釈、全${explanations.length}件`}>{summary}</UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown>
        <Text size="xs" fw={700} c="dimmed" mb={6}>この検索の解釈</Text>
        <Stack gap={4}>
          {explanations.map((explanation) => <Text size="sm" key={explanation}>{explanation}</Text>)}
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}

const LIBRARY_TABS: { value: LibraryTab; label: string }[] = [
  { value: "works", label: "作品" },
  { value: "people", label: "作者" },
  { value: "series", label: "シリーズ" },
  { value: "collections", label: "コレクション" },
];

type SearchSuggestionAction =
  | { kind: "navigate"; target: string }
  | { kind: "query"; query: string };

function quotedFilterValue(value: string) {
  // backend の検索文法には、わざと escape を設けていない。残り全部を飲み込む token を
  // 作るより、文字としての引用符を取り除くほうが安全。
  return `"${value.split('"').join("").trim()}"`;
}

export function searchSuggestionAction(item: SearchSuggestion): SearchSuggestionAction {
  const source = item.source?.trim();
  const sourceKey = item.sourceKey?.trim();
  if (item.kind === "author" && source && sourceKey) {
    return { kind: "navigate", target: `/people/${encodeURIComponent(source)}/${encodeURIComponent(sourceKey)}` };
  }
  if (item.kind === "series" && source && sourceKey) {
    return { kind: "navigate", target: `/series/${encodeURIComponent(source)}/${encodeURIComponent(sourceKey)}` };
  }
  // 題の候補の `sourceKey` は棚の作品の ID（UUID）。
  if (item.kind === "title" && sourceKey && (/^\d+$/.test(sourceKey) || SHELF_WORK_ID.test(sourceKey))) {
    return { kind: "navigate", target: `/works/${sourceKey.toLowerCase()}` };
  }
  if (item.kind === "author") return { kind: "query", query: `author:${quotedFilterValue(item.label)}` };
  if (item.kind === "series") return { kind: "query", query: `series:${quotedFilterValue(item.label)}` };
  if (item.kind === "tag") return { kind: "query", query: `tag:${quotedFilterValue(item.label)}` };
  return { kind: "query", query: quotedFilterValue(item.label) };
}

const SUGGESTION_KIND_LABEL: Record<string, string> = {
  author: "作者へ移動",
  series: "シリーズへ移動",
  title: "作品へ移動",
  tag: "タグで絞る",
};

function LibrarySearch({ value, onChange, versionScope, method, onMethodChange, conditions, onClearConditions, interpretation, searchHint }: {
  value: string;
  onChange: (value: string) => void;
  versionScope: LibraryVersionScope;
  method?: import("@/types/library").LibrarySearchMode;
  onMethodChange: (mode: import("@/types/library").LibrarySearchMode) => void;
  conditions: ActiveCondition[];
  onClearConditions: () => void;
  interpretation: ReactNode;
  /** 作品以外のタブで、何を探せる欄かを言う。 */
  searchHint?: string;
}) {
  const navigate = useAppNavigate();
  const [composing, setComposing] = useState(false);
  const [debounced] = useDebouncedValue(value, 180);
  const suggestionText = debounced.trim();
  // 本文が変わった後の debounce の間に、遅れた問い合わせの候補が選ばれないようにする。
  const suggestionQueryCurrent = suggestionText === value.trim();
  const combobox = useCombobox({ onDropdownClose: () => combobox.resetSelectedOption(), onDropdownOpen: () => combobox.resetSelectedOption() });
  const suggestions = useQuery({
    queryKey: ["search-suggest", suggestionText],
    queryFn: async () => (await shelfSearchSuggest(suggestionText, 8)).items,
    enabled: !composing && Boolean(suggestionText),
    staleTime: 5 * 60_000,
    gcTime: 60_000,
  });
  const items = suggestionQueryCurrent ? suggestions.data ?? [] : [];
  return (
    <Combobox store={combobox} onOptionSubmit={(selected) => {
      const index = Number(selected.slice("suggestion:".length));
      const item = Number.isSafeInteger(index) ? items[index] : undefined;
      if (!item) return;
      const action = searchSuggestionAction(item);
      if (action.kind === "navigate") navigate(action.target);
      else onChange(action.query);
      combobox.closeDropdown();
    }} withinPortal>
      {/* 候補が開いているかを支援技術へ伝える。Mantine の既定では出ない。 */}
      <Combobox.DropdownTarget>
        <div className="library-search">
          {method ? <SearchMethodMenu value={method} onChange={onMethodChange} includeHistory={versionScope === "all"} /> : <Icons.search size={IconSize.action} className="library-search__icon" aria-hidden />}
          <ActiveConditions conditions={conditions} />
          <Combobox.EventsTarget withExpandedAttribute>
        <input
          type="text"
          value={value}
          onChange={(event) => {
            onChange(event.currentTarget.value);
            if (!composing) { combobox.openDropdown(); combobox.updateSelectedOptionIndex(); }
          }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(event) => { setComposing(false); onChange(event.currentTarget.value); combobox.openDropdown(); }}
          onFocus={() => combobox.openDropdown()}
          onClick={() => combobox.openDropdown()}
          onBlur={() => combobox.closeDropdown()}
          onKeyDown={(event) => {
            // 候補があるときの Enter は Combobox のもの（選んだものを確定する）。
            // 候補が無いときは誰も受けていなかったので、**押しても何も起きな
            // かった**。検索欄で Enter が無反応なのは、それだけで壊れて見える。
            //
            // 変換の確定で飛んでくる Enter は数えない。`isComposing` は
            // `onCompositionEnd` より前に立つので、こちらで見る必要がある。
            if (event.key !== "Enter" || composing || event.nativeEvent.isComposing) return;
            if (combobox.getSelectedOptionIndex() >= 0) return;
            event.preventDefault();
            combobox.closeDropdown();
          }}
          placeholder={conditions.length ? "語を足して検索" : searchHint ? searchHint : method === "semantic" ? "内容の近い作品を検索" : versionScope === "all" ? "現在版と過去版を検索" : "タイトル、作者、タグ、本文を検索"}
          aria-label="ライブラリを検索"
          maxLength={MAX_SEARCH_LENGTH}
        />
          </Combobox.EventsTarget>
          {interpretation}
          {value && <Combobox.ClearButton size="sm" aria-label="検索語を消す" onClear={() => onChange("")} />}
          {conditions.length > 0 && <Button size="compact-sm" variant="subtle" className="library-search__clear" onClick={onClearConditions}>条件をすべて解除</Button>}
        </div>
      </Combobox.DropdownTarget>
      <Combobox.Dropdown hidden={!value.trim() || composing}>
        <Combobox.Options>
          {!suggestionQueryCurrent || suggestions.isLoading ? <Combobox.Empty>候補を検索中…</Combobox.Empty> : items.length ? items.map((item, index) => <Combobox.Option value={`suggestion:${index}`} key={`${item.kind}:${item.source ?? ""}:${item.sourceKey ?? item.value}`}><Group justify="space-between" wrap="nowrap"><Text size="sm" className="library-search__suggestion-label identity-name">{item.label}</Text><Group gap={5} wrap="nowrap" className="library-search__suggestion-meta">{item.exactMatch && <Badge size="xs" variant="filled" color="piep">完全一致</Badge>}<Badge size="xs" variant="light" color="piep">{SUGGESTION_KIND_LABEL[item.kind] ?? item.kind}</Badge>{typeof item.count === "number" && <Text size="xs" c="dimmed">{formatNumber(item.count)}件</Text>}</Group></Group></Combobox.Option>) : <Combobox.Empty>候補はありません。入力した言葉でそのまま探しています</Combobox.Empty>}
        </Combobox.Options>
        <Combobox.Footer><Text size="xs" c="dimmed">Enterで入力した語を検索 · ↑↓で候補を選択 · 作品URLや id:番号 でも検索できます</Text></Combobox.Footer>
      </Combobox.Dropdown>
    </Combobox>
  );
}

const AUTHOR_SOURCE_ORDER = ["pixiv", "fanbox"];

type FilterSection = "entity" | "basic" | "status" | "authors" | "tags" | "dates" | "content";
type FacetKind = "authors" | "tags";
type FacetTarget = "include" | "exclude";

interface SpotlightCondition {
  id: string;
  label: string;
  detail: string;
  keywords: string;
  active: boolean;
}

function orderedAuthorSources(sources: string[] | undefined) {
  return [...new Set(sources ?? [])].sort((left, right) => {
    const leftIndex = AUTHOR_SOURCE_ORDER.indexOf(left);
    const rightIndex = AUTHOR_SOURCE_ORDER.indexOf(right);
    return (leftIndex < 0 ? AUTHOR_SOURCE_ORDER.length : leftIndex)
      - (rightIndex < 0 ? AUTHOR_SOURCE_ORDER.length : rightIndex)
      || left.localeCompare(right);
  });
}

function facetMatches(facets: FacetCount[], query: string, limit: number) {
  const normalized = query.trim().toLocaleLowerCase("ja-JP");
  if (!normalized) return facets.slice(0, limit);
  return facets
    .map((facet, index) => {
      const name = facet.name.toLocaleLowerCase("ja-JP");
      const position = name.indexOf(normalized);
      return { facet, index, position, rank: name === normalized ? 0 : position === 0 ? 1 : 2 };
    })
    .filter((match) => match.position >= 0)
    .sort((left, right) => left.rank - right.rank
      || left.position - right.position
      || right.facet.count - left.facet.count
      || left.index - right.index)
    .slice(0, limit)
    .map((match) => match.facet);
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

function FacetSelectionPanel({ kind, facets, include, exclude, headerAction, onToggle }: {
  kind: FacetKind;
  facets: FacetCount[];
  include: string[];
  exclude: string[];
  headerAction?: ReactNode;
  onToggle: (name: string, target: FacetTarget) => void;
}) {
  const noun = kind === "authors" ? "作者" : "タグ";
  const included = new Set(include);
  const excluded = new Set(exclude);
  const suggestions = facets.slice(0, 8);
  return (
    <Stack gap="xs">
      <div className="filter-spotlight__facet-heading">
        <Text size="xs" fw={700} c="dimmed">候補</Text>
        {headerAction}
      </div>
      {suggestions.length ? (
        <div className="filter-spotlight__quick-grid">
          {suggestions.map((facet) => (
            <div className="filter-spotlight__quick-option" key={facet.name}>
              <span className="filter-spotlight__facet-identity">
                {kind === "authors" && (
                  <span className="filter-spotlight__provider-marks">
                    {orderedAuthorSources(facet.sources).map((source) => <ProviderMark key={source} provider={source} compact />)}
                  </span>
                )}
                {kind === "tags" && <Icons.tag size={IconSize.menu} aria-hidden />}
                <Text component="span" size="sm" className="filter-spotlight__facet-name">{facet.name}</Text>
                <Badge size="xs" variant="light" color="gray">{formatNumber(facet.count)}</Badge>
              </span>
              <span className="filter-spotlight__facet-actions">
                <Button
                  size="compact-xs"
                  variant={included.has(facet.name) ? "filled" : "subtle"}
                  aria-pressed={included.has(facet.name)}
                  aria-label={`${facet.name}を含める${noun}へ追加`}
                  onClick={() => onToggle(facet.name, "include")}
                >
                  含める
                </Button>
                <Button
                  size="compact-xs"
                  variant={excluded.has(facet.name) ? "filled" : "subtle"}
                  color="red"
                  aria-pressed={excluded.has(facet.name)}
                  aria-label={`${facet.name}を除外する${noun}へ追加`}
                  onClick={() => onToggle(facet.name, "exclude")}
                >
                  除外
                </Button>
              </span>
            </div>
          ))}
        </div>
      ) : <Text size="sm" c="dimmed">候補がありません</Text>}
    </Stack>
  );
}

function FacetSearchChoices({ kind, facets, include, exclude }: {
  kind: FacetKind;
  facets: FacetCount[];
  include: string[];
  exclude: string[];
}) {
  const prefix = kind === "authors" ? "author" : "tag";
  const included = new Set(include);
  const excluded = new Set(exclude);
  return facets.map((facet, index) => (
    <div className="filter-spotlight__result-choice-row" role="presentation" key={facet.name}>
      <Combobox.Option
        className="filter-spotlight__result-choice filter-spotlight__result-choice--include"
        value={`${prefix}:include:${index}`}
        active={included.has(facet.name)}
        aria-label={`${facet.name}を含める`}
      >
        <span className="filter-spotlight__result-row filter-spotlight__result-row--facet">
          <Icons.confirm size={IconSize.menu} opacity={included.has(facet.name) ? 1 : 0} aria-hidden />
          {kind === "authors" ? (
            <span className="filter-spotlight__provider-marks">{orderedAuthorSources(facet.sources).map((source) => <ProviderMark key={source} provider={source} compact />)}</span>
          ) : <Icons.tag size={IconSize.menu} aria-hidden />}
          <Text component="span" size="sm" className="filter-spotlight__facet-name">{facet.name}</Text>
          <Badge size="xs" variant="light" color="gray">{formatNumber(facet.count)}</Badge>
          <span className="filter-spotlight__result-action-label">含める</span>
        </span>
      </Combobox.Option>
      <Combobox.Option
        className="filter-spotlight__result-choice filter-spotlight__result-choice--exclude"
        value={`${prefix}:exclude:${index}`}
        active={excluded.has(facet.name)}
        aria-label={`${facet.name}を除外`}
        data-tone="exclude"
      >
        除外
      </Combobox.Option>
    </div>
  ));
}

function SelectionTokenScroller({ label, itemKey, children }: {
  label: string;
  itemKey: string;
  children: ReactNode;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [scrollState, setScrollState] = useState({ overflow: false, before: false, after: false });
  const measure = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const max = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
    const availableWithoutControls = viewport.parentElement?.clientWidth ?? viewport.clientWidth;
    const overflow = viewport.scrollWidth > availableWithoutControls + 1;
    const next = {
      overflow,
      before: overflow && viewport.scrollLeft > 1,
      after: overflow && viewport.scrollLeft < max - 1,
    };
    setScrollState((current) => (
      current.overflow === next.overflow && current.before === next.before && current.after === next.after
        ? current
        : next
    ));
  }, []);

  useLayoutEffect(() => {
    measure();
    const viewport = viewportRef.current;
    const observer = viewport && typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (viewport) observer?.observe(viewport);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [itemKey, measure]);

  const move = (direction: -1 | 1) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    viewport.scrollBy({ left: direction * Math.max(140, viewport.clientWidth * 0.72), behavior: "smooth" });
  };

  return (
    <div className="filter-spotlight__selection-scroller" data-overflow={scrollState.overflow || undefined}>
      {scrollState.overflow && (
        <ActionIcon
          className="filter-spotlight__selection-scroll-button"
          size="xs"
          variant="subtle"
          color="gray"
          aria-label={`${label}を前へ`}
          disabled={!scrollState.before}
          onClick={() => move(-1)}
        >
          <Icons.previous size={IconSize.menu} aria-hidden />
        </ActionIcon>
      )}
      <div
        ref={viewportRef}
        className="filter-spotlight__selection-tokens"
        role="group"
        aria-label={`${label}の選択項目`}
        tabIndex={scrollState.overflow ? 0 : undefined}
        onScroll={measure}
        onWheel={(event) => {
          const viewport = viewportRef.current;
          if (!viewport || !scrollState.overflow) return;
          const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
          if ((delta < 0 && scrollState.before) || (delta > 0 && scrollState.after)) {
            event.preventDefault();
            viewport.scrollLeft += delta;
          }
        }}
      >
        {children}
      </div>
      {scrollState.overflow && (
        <ActionIcon
          className="filter-spotlight__selection-scroll-button"
          size="xs"
          variant="subtle"
          color="gray"
          aria-label={`${label}を後ろへ`}
          disabled={!scrollState.after}
          onClick={() => move(1)}
        >
          <Icons.next size={IconSize.menu} aria-hidden />
        </ActionIcon>
      )}
    </div>
  );
}

function FacetSelectionSummary({ filters, onRemove }: {
  filters: Filters;
  onRemove: (kind: FacetKind, name: string, target: FacetTarget) => void;
}) {
  const includedCount = filters.authorsInclude.length + filters.tagsInclude.length;
  const excludedCount = filters.authorsExclude.length + filters.tagsExclude.length;
  if (!includedCount && !excludedCount) return null;
  return (
    <div className="filter-spotlight__selection-summary" aria-label="選択中の条件">
      <section className="filter-spotlight__selection-lane" aria-label="含める条件">
        <span className="filter-spotlight__selection-label"><span>含める</span><b>{formatNumber(includedCount)}</b></span>
        {includedCount ? (
          <SelectionTokenScroller
            label="含める条件"
            itemKey={[...filters.authorsInclude.map((value) => `a:${value}`), ...filters.tagsInclude.map((value) => `t:${value}`)].join("\u0000")}
          >
            {filters.authorsInclude.map((author) => <FilterToken key={`summary:author:+${author}`} label={`作者: ${author}`} onRemove={() => onRemove("authors", author, "include")} />)}
            {filters.tagsInclude.map((tag) => <FilterToken key={`summary:tag:+${tag}`} label={`#${tag}`} onRemove={() => onRemove("tags", tag, "include")} />)}
          </SelectionTokenScroller>
        ) : <span className="filter-spotlight__selection-empty">指定なし</span>}
      </section>
      <section className="filter-spotlight__selection-lane" aria-label="除外する条件">
        <span className="filter-spotlight__selection-label" data-tone="exclude"><span>除外</span><b>{formatNumber(excludedCount)}</b></span>
        {excludedCount ? (
          <SelectionTokenScroller
            label="除外する条件"
            itemKey={[...filters.authorsExclude.map((value) => `a:${value}`), ...filters.tagsExclude.map((value) => `t:${value}`)].join("\u0000")}
          >
            {filters.authorsExclude.map((author) => <FilterToken key={`summary:author:-${author}`} label={`作者: ${author}`} tone="exclude" onRemove={() => onRemove("authors", author, "exclude")} />)}
            {filters.tagsExclude.map((tag) => <FilterToken key={`summary:tag:-${tag}`} label={`#${tag}`} tone="exclude" onRemove={() => onRemove("tags", tag, "exclude")} />)}
          </SelectionTokenScroller>
        ) : <span className="filter-spotlight__selection-empty">指定なし</span>}
      </section>
    </div>
  );
}

const RECENT_DATE_PRESETS = [
  { value: "7", label: "直近7日" },
  { value: "30", label: "直近30日" },
  { value: "365", label: "直近1年" },
] as const;
type RecentDatePreset = (typeof RECENT_DATE_PRESETS)[number]["value"];

/** 今日から `days` 日さかのぼった日付（その日を含む）。入力欄と同じ YYYY-MM-DD。 */
function recentDateFrom(days: RecentDatePreset, today = new Date()): string {
  const from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - Number(days) + 1);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${from.getFullYear()}-${pad(from.getMonth() + 1)}-${pad(from.getDate())}`;
}

/** いまの開始日・終了日が、どの「直近」と同じか。手で入れた期間なら null。 */
function recentDatePreset(dateFrom: string, dateTo: string): RecentDatePreset | null {
  if (!dateFrom || dateTo) return null;
  return RECENT_DATE_PRESETS.find((preset) => recentDateFrom(preset.value) === dateFrom)?.value ?? null;
}

function FilterForm({ value, scope, versionScope, tab, authors, tags, contentTypes, onApply }: {
  value: Filters;
  scope: EntityScopeFilters;
  versionScope: LibraryVersionScope;
  tab: LibraryTab;
  authors: FacetCount[];
  tags: FacetCount[];
  contentTypes: { value: string; label: string }[];
  onApply: (value: Filters, scope: EntityScopeFilters, versionScope: LibraryVersionScope) => void;
}) {
  const [draft, setDraft] = useState(() => normalizeFilters(value));
  const [scopeDraft, setScopeDraft] = useState(scope);
  const [versionScopeDraft, setVersionScopeDraft] = useState(versionScope);
  const entityTab = tab === "people" || tab === "series";
  const entityNoun = tab === "series" ? "シリーズ" : "作者";
  const [activeSection, setActiveSection] = useState<FilterSection>(() => entityTab ? "entity" : "status");
  const [filterSearch, setFilterSearch] = useState("");
  const [debouncedFilterSearch] = useDebouncedValue(filterSearch, 180);
  const searchCombobox = useCombobox({
    onDropdownClose: () => searchCombobox.resetSelectedOption(),
  });
  // 値で比べる。適用中の条件は移動のたびにアドレスから組み直され、毎回新しいオブジェクトに
  // なると、入力途中のフォームがリセットされた。
  const applied = JSON.stringify(value);
  useEffect(() => setDraft(normalizeFilters(JSON.parse(applied) as Filters)), [applied]);
  const appliedScope = JSON.stringify(scope);
  useEffect(() => setScopeDraft(JSON.parse(appliedScope) as EntityScopeFilters), [appliedScope]);
  useEffect(() => setVersionScopeDraft(versionScope), [versionScope]);
  useEffect(() => {
    if (!entityTab && activeSection === "entity") setActiveSection("status");
  }, [activeSection, entityTab]);
  const min = numericFilterOrNull(draft.minChars);
  const max = numericFilterOrNull(draft.maxChars);
  const invalidRange = min !== null && max !== null && min > max;
  const minAssets = numericFilterOrNull(draft.minAssets);
  const maxAssets = numericFilterOrNull(draft.maxAssets);
  const invalidAssetRange = minAssets !== null && maxAssets !== null && minAssets > maxAssets;
  const minSizeMb = decimalFilter(draft.minSizeMb);
  const maxSizeMb = decimalFilter(draft.maxSizeMb);
  const invalidSizeRange = minSizeMb !== "" && maxSizeMb !== "" && minSizeMb > maxSizeMb;
  const invalidDateRange = Boolean(draft.dateFrom && draft.dateTo && draft.dateFrom > draft.dateTo);
  const normalizedSearch = debouncedFilterSearch.trim().toLocaleLowerCase("ja-JP");
  const remoteAuthors = useQuery({
    queryKey: ["filter-facet-search", "authors", normalizedSearch],
    queryFn: () => shelfSearchFilterFacets("authors", normalizedSearch, 12),
    enabled: Boolean(normalizedSearch),
    staleTime: 5 * 60_000,
    gcTime: 60_000,
  });
  const remoteTags = useQuery({
    queryKey: ["filter-facet-search", "tags", normalizedSearch],
    queryFn: () => shelfSearchFilterFacets("tags", normalizedSearch, 12),
    enabled: Boolean(normalizedSearch),
    staleTime: 5 * 60_000,
    gcTime: 60_000,
  });
  const authorResults = useMemo(
    () => facetMatches(remoteAuthors.data ?? authors, normalizedSearch, 8),
    [authors, normalizedSearch, remoteAuthors.data],
  );
  const tagResults = useMemo(
    () => facetMatches(remoteTags.data ?? tags, normalizedSearch, 8),
    [normalizedSearch, remoteTags.data, tags],
  );

  const basicCount = draft.sources.length
    + Number(Boolean(draft.contentType))
    + Number(draft.favorite || draft.excludeFavorite)
    + Number(Boolean(draft.watch));
  const authorCount = draft.authorsInclude.length + draft.authorsExclude.length;
  const tagCount = draft.tagsInclude.length + draft.tagsExclude.length;
  const dateCount = Number(Boolean(draft.dateFrom)) + Number(Boolean(draft.dateTo));
  const contentCount = Number(draft.minChars !== "") + Number(draft.maxChars !== "")
    + Number(draft.minAssets !== "") + Number(draft.maxAssets !== "")
    + Number(draft.minSizeMb !== "") + Number(draft.maxSizeMb !== "")
    + Number(Boolean(draft.assetFilter)) + Number(Boolean(draft.seriesFilter)) + Number(Boolean(draft.seriesKey));
  const statusCount = Number(draft.readingOnly) + Number(!entityTab && versionScopeDraft === "all")
    + Number(Boolean(draft.revisionFilter))
    + Number(Boolean(draft.acquisitionFilter))
    + Number(Boolean(draft.editFilter))
    + Number(Boolean(draft.coverFilter));
  const entityCount = entityScopeCount(scopeDraft);
  const totalCount = basicCount + statusCount + authorCount + tagCount + dateCount + contentCount + (entityTab ? entityCount : 0);
  const sectionOptions: { value: FilterSection; label: string; count: number }[] = [
    ...(entityTab ? [{ value: "entity" as const, label: `${entityNoun}一覧`, count: entityCount }] : []),
    { value: "status", label: "保存状態", count: statusCount },
    { value: "basic", label: entityTab ? "作品" : "基本", count: basicCount },
    { value: "authors", label: "作者", count: authorCount },
    { value: "tags", label: "タグ", count: tagCount },
    { value: "dates", label: "日付", count: dateCount },
    { value: "content", label: "内容・ファイル", count: contentCount },
  ];

  const conditions = useMemo<SpotlightCondition[]>(() => [
    ...sourceOptions.map(({ value, label }) => ({
      id: `source:${value}`, label: `${label} の作品`, detail: "保存元",
      keywords: `${value} ${sourceSearchKeywords[value] ?? ""} 保存元 ソース`, active: draft.sources.includes(value),
    })),
    { id: "reading", label: "読みかけの作品", detail: "保存状態", keywords: "読む 読書 読みかけ 途中", active: draft.readingOnly },
    { id: "favorite:exclude", label: "お気に入り以外", detail: "基本", keywords: "お気に入り以外 除外", active: draft.excludeFavorite },
    { id: "favorite", label: "お気に入りのみ", detail: "基本", keywords: "お気に入り favorite 基本", active: draft.favorite },
    { id: "watch:watched", label: "更新監視中のみ", detail: "基本", keywords: "更新 監視中 watched 基本", active: draft.watch === "watched" },
    { id: "watch:unwatched", label: "未監視のみ", detail: "基本", keywords: "更新 未監視 unwatched 基本", active: draft.watch === "unwatched" },
    ...(!entityTab ? [
      { id: "versions:current", label: "現在版だけを検索", detail: "状態", keywords: "現在版 最新版 検索対象", active: versionScopeDraft === "current" },
      { id: "versions:all", label: "過去版も検索", detail: "状態", keywords: "過去版 履歴 改稿 検索対象", active: versionScopeDraft === "all" },
    ] : []),
    { id: "revision:revised", label: "改稿された作品", detail: "状態", keywords: "履歴 改稿 バージョン 版", active: draft.revisionFilter === "revised" },
    { id: "revision:pending_revision", label: "未保存の改稿あり", detail: "保存状態", keywords: "更新 改稿 未保存 差分", active: draft.revisionFilter === "pending_revision" },
    { id: "revision:saved_revisions", label: "保存済みの改稿あり", detail: "保存状態", keywords: "過去版 履歴 保存済み", active: draft.revisionFilter === "saved_revisions" },
    { id: "revision:first_version", label: "改稿を保存していない作品", detail: "状態", keywords: "初版 未改稿 バージョン", active: draft.revisionFilter === "first_version" },
    ...acquisitionFilters.map(({ value, label }) => ({ id: `acquisition:${value}`, label: `${label}の作品`, detail: "状態", keywords: `取得 状態 保留 ${value === "incomplete" ? "本文保存済み 挿絵 欠落" : value === "unavailable" ? "削除 非公開" : ""}`, active: draft.acquisitionFilter === value })),
    { id: "edit:edited", label: "ローカル編集がある作品", detail: "状態", keywords: "ローカル 編集 修正", active: draft.editFilter === "edited" },
    { id: "edit:unedited", label: "ローカル編集がない作品", detail: "状態", keywords: "未編集 オリジナル", active: draft.editFilter === "unedited" },
    { id: "cover:has_cover", label: "表紙がある作品", detail: "状態", keywords: "表紙 カバー 画像", active: draft.coverFilter === "has_cover" },
    { id: "cover:no_cover", label: "表紙がない作品", detail: "状態", keywords: "表紙なし カバーなし", active: draft.coverFilter === "no_cover" },
    { id: "tagmode:and", label: "タグをすべて含む", detail: "AND", keywords: "タグ すべて and 条件", active: draft.tagMode === "and" },
    { id: "tagmode:or", label: "タグのどれかを含む", detail: "OR", keywords: "タグ どれか or 条件", active: draft.tagMode === "or" },
    { id: "section:authors", label: "作者を設定", detail: "設定を開く", keywords: "作者 クリエイター 含める 除外", active: activeSection === "authors" },
    { id: "section:status", label: "作品の状態を設定", detail: "設定を開く", keywords: "現在版 過去版 履歴 編集 表紙", active: activeSection === "status" },
    { id: "section:tags", label: "タグを設定", detail: "設定を開く", keywords: "タグ 含める 除外", active: activeSection === "tags" },
    { id: "section:dates", label: "日付を設定", detail: "設定を開く", keywords: "保存日 公開日 更新日 期間", active: activeSection === "dates" },
    { id: "section:content", label: "内容・ファイルを設定", detail: "設定を開く", keywords: "文字数 シリーズ 画像 添付 ファイル 容量 件数", active: activeSection === "content" },
    { id: "series:in_series", label: "シリーズ作品のみ", detail: "内容・ファイル", keywords: "シリーズ 連載", active: draft.seriesFilter === "in_series" },
    { id: "series:standalone", label: "単発作品のみ", detail: "内容・ファイル", keywords: "単発 シリーズなし", active: draft.seriesFilter === "standalone" },
    { id: "asset:has_assets", label: "添付がある作品", detail: "内容・ファイル", keywords: "画像 添付 ファイル", active: draft.assetFilter === "has_assets" },
    { id: "asset:has_files", label: "画像以外のファイルがある作品", detail: "内容・ファイル", keywords: "PDF 添付 ファイル", active: draft.assetFilter === "has_files" },
    { id: "asset:has_images_and_files", label: "画像とファイルの両方がある作品", detail: "内容・ファイル", keywords: "画像 添付 ファイル", active: draft.assetFilter === "has_images_and_files" },
    { id: "asset:has_images", label: "画像がある作品", detail: "内容・ファイル", keywords: "画像 添付", active: draft.assetFilter === "has_images" },
    { id: "asset:no_assets", label: "添付がない作品", detail: "内容・ファイル", keywords: "添付なし 画像なし", active: draft.assetFilter === "no_assets" },
    ...contentTypes.map((item) => ({
      id: `content:${item.value}`,
      label: `${contentTypeLabel(item.value)}のみ`,
      detail: "コンテンツ種別",
      keywords: `${item.value} ${contentTypeLabel(item.value)} コンテンツ 種別`,
      active: draft.contentType === item.value,
    })),
  ], [activeSection, contentTypes, draft.acquisitionFilter, draft.assetFilter, draft.contentType, draft.coverFilter, draft.editFilter, draft.favorite, draft.excludeFavorite, draft.readingOnly, draft.revisionFilter, draft.seriesFilter, draft.sources, draft.tagMode, draft.watch, entityTab, versionScopeDraft]);
  const conditionResults = useMemo(() => conditions.filter((condition) => (
    `${condition.label} ${condition.detail} ${condition.keywords}`.toLocaleLowerCase("ja-JP").includes(normalizedSearch)
  )).slice(0, 8), [conditions, normalizedSearch]);

  const toggleFacet = (kind: FacetKind, name: string, target: FacetTarget) => {
    setDraft((current) => {
      const include = kind === "authors" ? current.authorsInclude : current.tagsInclude;
      const exclude = kind === "authors" ? current.authorsExclude : current.tagsExclude;
      const currentTarget = target === "include" ? include : exclude;
      const nextTarget = currentTarget.includes(name)
        ? currentTarget.filter((item) => item !== name)
        : [...currentTarget, name];
      const nextOther = (target === "include" ? exclude : include).filter((item) => item !== name);
      if (kind === "authors") return target === "include"
        ? { ...current, authorsInclude: nextTarget, authorsExclude: nextOther }
        : { ...current, authorsExclude: nextTarget, authorsInclude: nextOther };
      return target === "include"
        ? { ...current, tagsInclude: nextTarget, tagsExclude: nextOther }
        : { ...current, tagsExclude: nextTarget, tagsInclude: nextOther };
    });
  };

  const applyCondition = (id: string) => {
    if (id.startsWith("section:")) {
      const next = id.slice("section:".length) as FilterSection;
      setActiveSection(next);
      setFilterSearch("");
      searchCombobox.closeDropdown();
      return;
    }
    if (id.startsWith("versions:")) {
      setVersionScopeDraft(id.endsWith(":all") ? "all" : "current");
      return;
    }
    setDraft((current) => {
      if (id === "reading") return { ...current, readingOnly: !current.readingOnly };
      if (id === "favorite:exclude") return { ...current, excludeFavorite: !current.excludeFavorite, favorite: false };
      if (id === "favorite") return { ...current, favorite: !current.favorite, excludeFavorite: false };
      if (id.startsWith("source:")) {
        const source = id.slice("source:".length);
        return { ...current, sources: current.sources.includes(source) ? current.sources.filter((item) => item !== source) : [...current.sources, source] };
      }
      if (id.startsWith("watch:")) {
        const watch = parseWatchFilter(id.slice("watch:".length));
        return { ...current, watch: current.watch === watch ? null : watch };
      }
      if (id.startsWith("tagmode:")) return { ...current, tagMode: id.endsWith(":or") ? "or" : "and" };
      if (id.startsWith("series:")) {
        const seriesFilter = parseSeriesFilter(id.slice("series:".length));
        return { ...current, seriesFilter: current.seriesFilter === seriesFilter ? null : seriesFilter };
      }
      if (id.startsWith("asset:")) {
        const assetFilter = parseAssetFilter(id.slice("asset:".length));
        return { ...current, assetFilter: current.assetFilter === assetFilter ? null : assetFilter };
      }
      if (id.startsWith("revision:")) {
        const revisionFilter = parseRevisionFilter(id.slice("revision:".length));
        return { ...current, revisionFilter: current.revisionFilter === revisionFilter ? null : revisionFilter };
      }
      if (id.startsWith("acquisition:")) {
        const acquisitionFilter = parseAcquisitionFilter(id.slice("acquisition:".length));
        return { ...current, acquisitionFilter: current.acquisitionFilter === acquisitionFilter ? null : acquisitionFilter };
      }
      if (id.startsWith("edit:")) {
        const editFilter = parseEditFilter(id.slice("edit:".length));
        return { ...current, editFilter: current.editFilter === editFilter ? null : editFilter };
      }
      if (id.startsWith("cover:")) {
        const coverFilter = parseCoverFilter(id.slice("cover:".length));
        return { ...current, coverFilter: current.coverFilter === coverFilter ? null : coverFilter };
      }
      if (id.startsWith("content:")) {
        const contentType = id.slice("content:".length);
        return { ...current, contentType: current.contentType === contentType ? null : contentType };
      }
      return current;
    });
  };

  const chooseSection = (section: FilterSection) => {
    setActiveSection(section);
    document.querySelector(".filter-spotlight__panel")?.scrollTo?.({ top: 0 });
    setFilterSearch("");
    searchCombobox.closeDropdown();
  };

  const reset = () => {
    setDraft(initialFilters);
    setScopeDraft(initialEntityScope);
    setVersionScopeDraft("current");
    setActiveSection(entityTab ? "entity" : "status");
    setFilterSearch("");
    searchCombobox.closeDropdown();
  };

  return (
    <div className="filter-form">
      <Combobox
        store={searchCombobox}
        withinPortal={false}
        position="bottom-start"
        onOptionSubmit={(selected) => {
          if (selected.startsWith("condition:")) {
            const condition = conditionResults[Number(selected.slice("condition:".length))];
            if (condition) applyCondition(condition.id);
            return;
          }
          const facetSelection = /^(author|tag):(include|exclude):(\d+)$/.exec(selected);
          if (!facetSelection) return;
          const [, kind, target, rawIndex] = facetSelection;
          const facet = (kind === "author" ? authorResults : tagResults)[Number(rawIndex)];
          if (facet) toggleFacet(kind === "author" ? "authors" : "tags", facet.name, target as FacetTarget);
          searchCombobox.updateSelectedOptionIndex();
        }}
      >
        <div className="filter-spotlight__search-zone">
          <div className="filter-spotlight__search-row">
            <Combobox.Target>
              <TextInput
                size="sm"
                aria-label="条件を検索"
                placeholder="作者・タグ・条件を検索"
                value={filterSearch}
                maxLength={120}
                data-autofocus
                leftSection={<Icons.search size={IconSize.action} />}
                rightSection={filterSearch ? (
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    aria-label="検索をクリア"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => { setFilterSearch(""); searchCombobox.closeDropdown(); }}
                  >
                    <Icons.cancel size={IconSize.menu} />
                  </ActionIcon>
                ) : undefined}
                rightSectionPointerEvents={filterSearch ? "all" : "none"}
                onFocus={() => { if (filterSearch.trim()) searchCombobox.openDropdown(); }}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  setFilterSearch(next);
                  if (next.trim()) {
                    searchCombobox.openDropdown();
                    searchCombobox.updateSelectedOptionIndex();
                  } else searchCombobox.closeDropdown();
                }}
              />
            </Combobox.Target>
          </div>
          <Combobox.Dropdown className="filter-spotlight__dropdown">
            <Combobox.Options className="filter-spotlight__results">
              {conditionResults.length > 0 && (
                <Combobox.Group label="条件">
                  {conditionResults.map((condition, index) => (
                    <Combobox.Option value={`condition:${index}`} key={condition.id} active={condition.active}>
                      <div className="filter-spotlight__result-row">
                        <Icons.confirm size={IconSize.menu} opacity={condition.active ? 1 : 0} aria-hidden />
                        <div><Text size="sm" className="filter-spotlight__facet-name">{condition.label}</Text><Text size="xs" c="dimmed">{condition.detail}</Text></div>
                      </div>
                    </Combobox.Option>
                  ))}
                </Combobox.Group>
              )}
              {authorResults.length > 0 && (
                <Combobox.Group label="作者">
                  <FacetSearchChoices kind="authors" facets={authorResults} include={draft.authorsInclude} exclude={draft.authorsExclude} />
                </Combobox.Group>
              )}
              {tagResults.length > 0 && (
                <Combobox.Group label="タグ">
                  <FacetSearchChoices kind="tags" facets={tagResults} include={draft.tagsInclude} exclude={draft.tagsExclude} />
                </Combobox.Group>
              )}
              {!conditionResults.length && !authorResults.length && !tagResults.length && (
                <Combobox.Empty>{remoteAuthors.isFetching || remoteTags.isFetching ? "検索中…" : "一致する候補がありません"}</Combobox.Empty>
              )}
            </Combobox.Options>
          </Combobox.Dropdown>
        </div>
      </Combobox>

      <div className="filter-form__fields">
        <div className="filter-spotlight__section-tabs" role="tablist" aria-orientation="vertical" aria-label="フィルターの種類">
          {sectionOptions.map((section) => (
            <UnstyledButton
              type="button"
              role="tab"
              id={`filter-spotlight-tab-${section.value}`}
              aria-controls={`filter-spotlight-panel-${section.value}`}
              aria-selected={activeSection === section.value}
              data-active={activeSection === section.value || undefined}
              className="filter-spotlight__section-tab"
              key={section.value}
              onClick={() => chooseSection(section.value)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                event.preventDefault();
                const next = sectionOptions[(sectionOptions.indexOf(section) + (event.key === "ArrowDown" ? 1 : -1) + sectionOptions.length) % sectionOptions.length];
                chooseSection(next.value);
                document.getElementById(`filter-spotlight-tab-${next.value}`)?.focus();
              }}
            >
              <span>{section.label}</span>
              {section.count > 0 && <b>{formatNumber(section.count)}</b>}
            </UnstyledButton>
          ))}
        </div>

        <section
          className="filter-spotlight__panel"
          id={`filter-spotlight-panel-${activeSection}`}
          role="tabpanel"
          aria-labelledby={`filter-spotlight-tab-${activeSection}`}
        >
          {activeSection === "entity" && entityTab && (
            <Stack gap="sm">
              <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm">
                <FilterChoiceGroup label="更新監視" value={scopeDraft.watch} options={[{ value: "watched", label: "監視中" }, { value: "paused", label: "停止中" }, { value: "unwatched", label: "未登録" }]} onChange={(watch) => setScopeDraft({ ...scopeDraft, watch })} />
                {tab === "series" && <FilterChoiceGroup label="連載の状態" value={scopeDraft.concluded === null ? null : scopeDraft.concluded ? "concluded" : "ongoing"} options={[{ value: "concluded", label: "完結" }, { value: "ongoing", label: "連載中" }]} onChange={(state) => setScopeDraft({ ...scopeDraft, concluded: state === "concluded" ? true : state === "ongoing" ? false : null })} />}
              </SimpleGrid>
              <Box maw={240}>
                <NumberInput size="sm" label="作品数の下限" placeholder="指定なし" hideControls min={0} max={Number.MAX_SAFE_INTEGER} allowDecimal={false} allowNegative={false} value={scopeDraft.minWorkCount} onChange={(minWorkCount) => setScopeDraft({ ...scopeDraft, minWorkCount: numericFilter(typeof minWorkCount === "string" ? Number.parseInt(minWorkCount, 10) : minWorkCount) })} />
              </Box>
            </Stack>
          )}

          {activeSection === "basic" && (
            // どの項目も「押して選ぶ」にそろえる。保存元だけチェックボックス、ほかは
            // 開いて選ぶ一覧で、同じ択一なのに操作がばらばらだった。
            <Stack gap="sm">
              <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm">
                <FilterMultiChoiceGroup label="保存元" values={draft.sources} options={sourceOptions} onChange={(sources) => setDraft({ ...draft, sources })} />
                <FilterChoiceGroup label="お気に入り" value={draft.favorite ? "only" : draft.excludeFavorite ? "exclude" : null} options={[{ value: "only", label: "お気に入りのみ" }, { value: "exclude", label: "お気に入り以外" }]} onChange={(value) => setDraft({ ...draft, favorite: value === "only", excludeFavorite: value === "exclude" })} />
                <FilterChoiceGroup label="更新監視" value={draft.watch} options={[{ value: "watched", label: "監視中" }, { value: "unwatched", label: "未監視" }]} onChange={(watch) => setDraft({ ...draft, watch })} />
                {/* 種別は保存してあるものから作る。数が多いときだけ一覧から選ぶ。 */}
                {contentTypes.length <= 8
                  ? <FilterChoiceGroup label="コンテンツ種別" value={draft.contentType} options={contentTypes} onChange={(contentType) => setDraft({ ...draft, contentType })} />
                  : <Select size="sm" label="コンテンツ種別" placeholder="すべて" clearable data={contentTypes} value={draft.contentType} onChange={(contentType) => setDraft({ ...draft, contentType })} />}
              </SimpleGrid>
            </Stack>
          )}

          {activeSection === "status" && (
            <Stack gap="sm">
              <FilterChoiceGroup label="取得状態" value={draft.acquisitionFilter} options={acquisitionFilters} onChange={(acquisitionFilter) => setDraft({ ...draft, acquisitionFilter })} />
              <FilterChoiceGroup label="改稿状態" value={draft.revisionFilter} options={[{ value: "revised", label: "改稿あり" }, { value: "pending_revision", label: "未保存の改稿あり", startsGroup: true }, { value: "saved_revisions", label: "保存済みの改稿あり" }, { value: "first_version", label: "保存済みの改稿なし" }]} onChange={(revisionFilter) => setDraft({ ...draft, revisionFilter })} />
              <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm">
                <FilterChoiceGroup label="ローカル編集" value={draft.editFilter} options={[{ value: "edited", label: "編集あり" }, { value: "unedited", label: "編集なし" }]} onChange={(editFilter) => setDraft({ ...draft, editFilter })} />
                <FilterChoiceGroup label="表紙" value={draft.coverFilter} options={[{ value: "has_cover", label: "表紙あり" }, { value: "no_cover", label: "表紙なし" }]} onChange={(coverFilter) => setDraft({ ...draft, coverFilter })} />
                {/* 読みかけと検索する版も、上と同じ枠と押し方にする。枠の外に
                    チェックボックスと横いっぱいの切り替えが浮いていた。 */}
                <FilterChoiceGroup label="読書" value={draft.readingOnly ? "reading" : null} options={[{ value: "reading", label: "読みかけ" }]} onChange={(value) => setDraft({ ...draft, readingOnly: value === "reading" })} />
                {!entityTab && (
                  <div>
                    <FilterChoiceGroup label="検索する版" allLabel="現在版だけ" value={versionScopeDraft === "all" ? "all" : null} options={[{ value: "all", label: "過去版も含む" }]} onChange={(next) => setVersionScopeDraft(next === "all" ? "all" : "current")} />
                    {versionScopeDraft === "all" && <Text size="xs" c="dimmed" mt={6}>過去版で一致した結果も、作品ごとにまとめて表示します。</Text>}
                  </div>
                )}
              </SimpleGrid>
            </Stack>
          )}

          {activeSection === "authors" && (
            <FacetSelectionPanel
              kind="authors"
              facets={authors}
              include={draft.authorsInclude}
              exclude={draft.authorsExclude}
              onToggle={(name, target) => toggleFacet("authors", name, target)}
            />
          )}

          {activeSection === "tags" && (
            <FacetSelectionPanel
              kind="tags"
              facets={tags}
              include={draft.tagsInclude}
              exclude={draft.tagsExclude}
              headerAction={(
                <div className="filter-spotlight__tag-mode">
                  <Text size="xs" fw={700} c="dimmed">複数タグ</Text>
                  <SegmentedControl
                    size="xs"
                    aria-label="複数タグの条件"
                    value={draft.tagMode}
                    onChange={(tagMode) => setDraft({ ...draft, tagMode: tagMode === "or" ? "or" : "and" })}
                    data={[{ value: "and", label: "すべて含む" }, { value: "or", label: "どれか含む" }]}
                  />
                </div>
              )}
              onToggle={(name, target) => toggleFacet("tags", name, target)}
            />
          )}

          {activeSection === "dates" && (
            <Stack gap="sm">
              <FilterChoiceGroup label="日付の種類" allLabel={null} value={draft.dateField} options={DATE_FIELD_OPTIONS} onChange={(dateField) => setDraft({ ...draft, dateField: parseDateField(dateField) })} />
              {/* よく使う幅はひと押しで。日付を二つ入れるのは、決まった期間を見たいときだけ。 */}
              <FilterChoiceGroup label="期間" allLabel="指定なし" value={recentDatePreset(draft.dateFrom, draft.dateTo)} options={RECENT_DATE_PRESETS} onChange={(preset) => setDraft({ ...draft, dateFrom: preset ? recentDateFrom(preset) : "", dateTo: "" })} />
              <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm">
                <TextInput size="sm" type="date" label="開始日" value={draft.dateFrom} onChange={(event) => setDraft({ ...draft, dateFrom: event.currentTarget.value })} />
                <TextInput size="sm" type="date" label="終了日" value={draft.dateTo} onChange={(event) => setDraft({ ...draft, dateTo: event.currentTarget.value })} />
              </SimpleGrid>
              {invalidDateRange && <Alert color="red" py="xs">終了日は開始日以降にしてください。</Alert>}
            </Stack>
          )}

          {activeSection === "content" && (
            <Stack gap="md">
              <SeriesFilterSelect value={draft.seriesKey ? { key: draft.seriesKey, source: draft.seriesSource, label: draft.seriesLabel || draft.seriesKey } : null} onChange={(series) => setDraft({ ...draft, seriesKey: series?.key ?? null, seriesSource: series?.source ?? null, seriesLabel: series?.label ?? "" })} />
              <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm">
                <Select
                  size="sm"
                  label="シリーズ"
                  clearable
                  placeholder="すべて"
                  data={[{ value: "in_series", label: "シリーズ作品" }, { value: "standalone", label: "単発作品" }]}
                  value={draft.seriesFilter}
                  onChange={(seriesFilter) => setDraft({ ...draft, seriesFilter: parseSeriesFilter(seriesFilter) })}
                />
                <Select
                  size="sm"
                  label="添付ファイル"
                  clearable
                  placeholder="すべて"
                  data={[
                    { value: "has_assets", label: "添付あり" },
                    { value: "no_assets", label: "添付なし" },
                    { value: "has_images", label: "画像あり" },
                    { value: "has_files", label: "画像以外のファイルあり" },
                    { value: "has_images_and_files", label: "画像とファイルの両方" },
                  ]}
                  value={draft.assetFilter}
                  onChange={(assetFilter) => setDraft({ ...draft, assetFilter: parseAssetFilter(assetFilter) })}
                />
              </SimpleGrid>
              <Divider label="文字数" labelPosition="left" />
              <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm">
                <NumberInput size="sm" label="最小文字数" hideControls min={0} max={Number.MAX_SAFE_INTEGER} allowDecimal={false} allowNegative={false} thousandSeparator="," value={draft.minChars} onChange={(minChars) => setDraft({ ...draft, minChars })} />
                <NumberInput size="sm" label="最大文字数" hideControls min={0} max={Number.MAX_SAFE_INTEGER} allowDecimal={false} allowNegative={false} thousandSeparator="," value={draft.maxChars} onChange={(maxChars) => setDraft({ ...draft, maxChars })} />
              </SimpleGrid>
              {invalidRange && <Alert color="red" py="xs">最大文字数は最小文字数以上にしてください。</Alert>}
              <Divider label="添付数" labelPosition="left" />
              <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm">
                <NumberInput size="sm" label="最小添付数" hideControls min={0} max={Number.MAX_SAFE_INTEGER} allowDecimal={false} allowNegative={false} thousandSeparator="," value={draft.minAssets} onChange={(minAssets) => setDraft({ ...draft, minAssets })} />
                <NumberInput size="sm" label="最大添付数" hideControls min={0} max={Number.MAX_SAFE_INTEGER} allowDecimal={false} allowNegative={false} thousandSeparator="," value={draft.maxAssets} onChange={(maxAssets) => setDraft({ ...draft, maxAssets })} />
              </SimpleGrid>
              {invalidAssetRange && <Alert color="red" py="xs">最大添付数は最小添付数以上にしてください。</Alert>}
              <Divider label="ローカル容量" labelPosition="left" />
              <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="sm">
                <NumberInput size="sm" label="最小容量" suffix=" MB" hideControls min={0} max={Number.MAX_SAFE_INTEGER} decimalScale={2} allowDecimal allowNegative={false} thousandSeparator="," value={draft.minSizeMb} onChange={(minSizeMb) => setDraft({ ...draft, minSizeMb })} />
                <NumberInput size="sm" label="最大容量" suffix=" MB" hideControls min={0} max={Number.MAX_SAFE_INTEGER} decimalScale={2} allowDecimal allowNegative={false} thousandSeparator="," value={draft.maxSizeMb} onChange={(maxSizeMb) => setDraft({ ...draft, maxSizeMb })} />
              </SimpleGrid>
              {invalidSizeRange && <Alert color="red" py="xs">最大容量は最小容量以上にしてください。</Alert>}
            </Stack>
          )}
        </section>
      </div>
      {totalCount > 0 && <Group gap={6} px="md" py="xs" className="filter-draft-summary" aria-label="適用する条件">
        {conditions.filter((condition) => condition.active && !condition.id.startsWith("section:") && condition.id !== "versions:current" && condition.id !== "tagmode:and").map((condition) => <FilterToken key={condition.id} label={condition.label} onRemove={() => condition.id === "versions:all" ? setVersionScopeDraft("current") : applyCondition(condition.id)} />)}
        {draft.seriesKey && <FilterToken label={`シリーズ: ${draft.seriesLabel || draft.seriesKey}`} onRemove={() => setDraft({ ...draft, seriesKey: null, seriesSource: null, seriesLabel: "" })} />}
        {([['minChars','文字数 ≥'],['maxChars','文字数 ≤'],['minAssets','添付数 ≥'],['maxAssets','添付数 ≤'],['minSizeMb','容量(MB) ≥'],['maxSizeMb','容量(MB) ≤']] as const).filter(([key]) => draft[key] !== "").map(([key,label]) => <FilterToken key={key} label={`${label} ${draft[key]}`} onRemove={() => setDraft({ ...draft, [key]: "" })} />)}
        {(draft.dateFrom || draft.dateTo) && <FilterToken label={`${dateFieldLabel(draft.dateField)}: ${draft.dateFrom || "指定なし"}〜${draft.dateTo || "指定なし"}`} onRemove={() => setDraft({ ...draft, dateFrom: "", dateTo: "" })} />}
      </Group>}
      <FacetSelectionSummary filters={draft} onRemove={toggleFacet} />
      <div className="filter-form__actions">
        <Text size="sm" c="dimmed">{totalCount ? `${formatNumber(totalCount)}項目で絞り込み` : "すべての作品を表示"}</Text>
        <Group gap="sm" wrap="nowrap">
          <Button variant="default" onClick={reset}>リセット</Button>
          <Button disabled={invalidRange || invalidAssetRange || invalidSizeRange || invalidDateRange} onClick={() => onApply(normalizeFilters(draft), scopeDraft, versionScopeDraft)}>適用</Button>
        </Group>
      </div>
    </div>
  );
}
