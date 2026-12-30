import { getIpc } from "@/services/ipc";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MotionTabs as Tabs } from "@/components/MotionTabs";
import {
  ActionIcon,
  Alert,
  Anchor,
  Avatar,
  Badge,
  Box,
  Breadcrumbs,
  Button,
  Card,
  Group,
  Image,
  Paper,
  Popover,
  ScrollArea,
  SegmentedControl,
  Select,
  Stack,
  Text,
  TextInput,
  Timeline,
  Title,
  Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useLocalStorage } from "@mantine/hooks";
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Icons, IconSize } from "@/lib/icons";
import { NoImageMark } from "@/components/NoImageMark";
import { Note } from "@/components/Note";
import { useAppNavigate, useAppSearchParams, useReturnTo, useRouteParams } from "@/app/router";
import { ActionBar } from "@/components/ActionBar";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { BoundedJsonView } from "@/components/BoundedJsonView";
import { ExpandableText } from "@/components/ExpandableText";
import { ListPager, PagingModeToggle, useBoundedNumberedPage, usePageSize, usePagingMode } from "@/components/ListPager";
import { ScrollToTop } from "@/components/ScrollToTop";
import { holdRegionInPlace, scrollRegionIntoView } from "@/lib/scroll";
import { usePendingPageScroll, useSpendPendingPageScroll } from "@/features/library/usePendingPageScroll";
import { GroupContinue } from "@/features/library/GroupContinue";
import { useWorkSelection, WorkSelectionBar } from "@/features/library/workSelection";
import { VirtualizedWorkList } from "@/features/library/VirtualizedWorkList";
import { VirtualizedEntityGrid } from "@/features/library/VirtualizedEntityGrid";
import { parseViewMode, useViewMode } from "@/lib/viewMode";
import { boundedInfiniteListOptions, INFINITE_LIST_MAX_PAGES } from "@/lib/queryLimits";
import { externalBrand, ExternalServiceMark, getProvider, ProviderMark, sourceUrl } from "@/lib/providers";
import { errorMessage, formatDate, formatFreshness, formatNumber } from "@/lib/format";
import { runSingleCheck } from "@/features/updates/startSingleCheck";
import { shelfExportEntityArchive } from "@/services/shelfBackupApi";
import { openSingleDialog } from "@/services/dialogApi";
import { AuthorAssist } from "@/features/assist/AuthorAssist";
import { CollectionCard } from "@/features/collections/CollectionCard";
import { sortCollections } from "@/features/collections/CollectionsPanel";
import {
  getUpdateTarget,
  refreshEntityProfile,
  upsertUpdateTarget,
} from "@/services/dbApi";
import { ENTITY_SERIES_PAGE_SIZE, shelfEntity, shelfEntityOriginal, shelfEntityTags, shelfPersonSeries, shelfFileUrl } from "@/services/shelfApi";
import {
  searchShelf,
  shelfEntityCollections,
  shelfEntityVersions,
  invalidateShelf,
  shelfPersonEntry,
  shelfSeriesEntry,
  shelfSeriesFacet,
} from "@/features/library/shelf";
import { listPendingRevisionsCommand } from "@/services/updateJobApi";
import { openExternalUrl } from "@/services/openerApi";
import {
  defaultSortOrderFor,
  COLLECTION_SORT_OPTIONS,
  ENTITY_SORT_OPTIONS,
  parseCollectionSortBy,
  parseEntitySortBy,
  parseSortChoice,
  parseSortOrder,
  RELEVANCE_SORT_OPTION,
  SERIES_ORDER_SORT_OPTIONS,
  sortChoice,
  sortKeys,
  WORK_SORT_OPTIONS,
  type SortOption,
} from "@/features/library/sortOptions";
import type { CollectionSortBy } from "@/types/collections";
import type { EntityFacet, EntitySortBy, FacetCount, LibrarySortBy, LibrarySortOrder, ShelfEntry, PersonEntry, SeriesEntry, UpdateTarget } from "@/types/library";

/**
 * どの選択肢も、何で並べるかと向きの両方を言う。
 *
 * 「タイトル」だけでは あ と ん のどちらが先かが分からず、「文字数」では長いものが上か
 * どうかが分からない。選択肢に向きを書けば、推測しなくて済む。
 */
const ENTITY_WORK_SORT_VALUES = sortKeys([
  ...WORK_SORT_OPTIONS,
  ...SERIES_ORDER_SORT_OPTIONS,
  RELEVANCE_SORT_OPTION,
]);

/** この作者が実際に使うタグの chip の上限。入り切らない分と残りは popover に入れる。 */
const VISIBLE_TAG_CHIPS = 10;


export default function EntityPage({ kind }: { kind: "person" | "series" }) {
  const { source = "", sourceKey = "" } = useRouteParams(kind === "person" ? "/people/:source/:sourceKey" : "/series/:source/:sourceKey");
  // 経路の引数はルーターが decode している。もう一度 decode すると、正しい '%' で落ち、
  // 符号化された区切り文字を含むキーが壊れる。
  const key = sourceKey;
  const navigate = useAppNavigate();
  const returnTo = useReturnTo();
  const runtime = !getIpc().isPreview;
  const queryClient = useQueryClient();
  const [urlParams, setUrlParams] = useAppSearchParams();
  const tab = parseEntityTab(urlParams.get("tab"), kind);
  const tabsRef = useRef<HTMLDivElement>(null);
  const entityHeroRef = useRef<HTMLDivElement>(null);
  const entityMarksRef = useRef<HTMLDivElement>(null);
  const seriesCoverRef = useRef<HTMLDivElement>(null);
  const pageScroll = usePendingPageScroll();
  const armPendingPageScroll = pageScroll.arm;
  // タブの切り替えでページは動かさない。タブが変えるのは一覧の中身で、利用者のいる場所
  // ではない。query 文字列の書き換えでは動かない (移動は replace で、スクロールの復元は
  // 何もしない) が、パネル自体は動かしうる。切り替わる先はまだ行を取得していないので、
  // ページの高さが一気に縮み、ブラウザーが位置を詰めてしまう。タブの位置を保てばそれを
  // しのげる。
  const setTab = (value: string | null) => {
    holdRegionInPlace(tabsRef.current);
    const next = new URLSearchParams(urlParams);
    if (value && value !== "works") next.set("tab", value); else next.delete("tab");
    setUrlParams(next, { replace: true });
  };
  // 絞り込みは URL に置くので、ページを離れても残る。作品から戻ると絞り込んだ一覧に戻り、
  // 絞り込んだ作者の表示にリンクもできる。`replace` で書くので、絞り込み自体は履歴の
  // 段にならない。検索欄の打鍵ごとに項目を積むと、ほかがすべて埋もれる。
  const workQuery = (urlParams.get("q") ?? "").slice(0, 200);
  const activeTags = urlParams.getAll("tag").slice(0, 20);
  const builtInWorkSort: LibrarySortBy = kind === "series" ? "series_order" : "published";
  const [storedWorkSort, setStoredWorkSort] = useLocalStorage<unknown>({
    key: `piep.entity-work-sort.${kind}`,
    defaultValue: builtInWorkSort,
    getInitialValueInEffect: false,
  });
  const [storedWorkSortOrder, setStoredWorkSortOrder] = useLocalStorage<unknown>({
    key: `piep.entity-work-sort-order.${kind}`,
    defaultValue: null,
    getInitialValueInEffect: false,
  });
  const preferredWorkSort = parseEntityWorkSort(storedWorkSort, builtInWorkSort, kind, false);
  const defaultWorkSort: LibrarySortBy = workQuery ? "relevance" : preferredWorkSort;
  const sortBy = parseEntityWorkSort(urlParams.get("sort"), defaultWorkSort, kind, Boolean(workQuery));
  const sortOrder = parseSortOrder(
    urlParams.get("order"),
    !urlParams.has("sort") && !workQuery && sortBy === preferredWorkSort
      ? parseSortOrder(storedWorkSortOrder, defaultSortOrderFor(sortBy))
      : defaultSortOrderFor(sortBy),
  );
  const workSortOptions = useMemo<SortOption[]>(() => {
    // 1 人の作者の中では全行がその作者名なので、作者順のキーでは何も動かない。
    // シリーズには複数の作者の作品が入りうる。
    const workOptions = kind === "person"
      ? WORK_SORT_OPTIONS.filter((option) => !option.value.startsWith("author:"))
      : WORK_SORT_OPTIONS;
    const columnOptions = kind === "series"
      ? [...SERIES_ORDER_SORT_OPTIONS, ...workOptions]
      : workOptions;
    return workQuery ? [RELEVANCE_SORT_OPTION, ...columnOptions] : columnOptions;
  }, [kind, workQuery]);
  const patchUrl = (patch: { q?: string; tags?: string[]; sortBy?: LibrarySortBy; sortOrder?: LibrarySortOrder }) => {
    const next = new URLSearchParams(urlParams);
    if (patch.q !== undefined) {
      if (patch.q) next.set("q", patch.q);
      else {
        next.delete("q");
        if (next.get("sort") === "relevance") {
          next.delete("sort");
          next.delete("order");
        }
      }
    }
    if (patch.tags !== undefined) {
      next.delete("tag");
      patch.tags.forEach((tag) => next.append("tag", tag));
    }
    if (patch.sortBy !== undefined) {
      // 明示した既定値は明示のままにし、本文検索を始めても、指定した列が黙って
      // 関連度に置き換わらないようにする。
      next.set("sort", patch.sortBy);
      const order = patch.sortOrder ?? defaultSortOrderFor(patch.sortBy);
      if (order === defaultSortOrderFor(patch.sortBy)) next.delete("order");
      else next.set("order", order);
    }
    // ある条件の 7 ページ目は、別の条件の 7 ページ目ではない。
    next.delete("page");
    if (next.toString() === urlParams.toString()) return;
    armPendingPageScroll(next);
    setUrlParams(next, { replace: true });
  };
  const [pagingMode] = usePagingMode("entity");
  const [view, setView] = useViewMode("entity");
  const [pageSize] = usePageSize();
  // 関連度順は点数の続きから読み進めるので、何ページ目という位置が無い。ほかの並び順だけ番号で開ける。
  const searchingByRelevance = Boolean(workQuery) && sortBy === "relevance";
  const numberedPages = pagingMode === "pages" && !searchingByRelevance;
  const {
    page: pageParam,
    maxPage: maxDirectPage,
    limitNotice: pageLimitNotice,
    setPage,
  } = useBoundedNumberedPage(numberedPages, urlParams, setUrlParams, pageSize, armPendingPageScroll);
  const toggleTag = (tag: string) => patchUrl({
    tags: activeTags.includes(tag) ? activeTags.filter((item) => item !== tag) : [...activeTags, tag],
  });
  const shelfHead = useQuery({
    queryKey: ["shelf-entity", kind, source, key],
    queryFn: async () => {
      const head = await shelfEntity(kind, source, key);
      if (!head) throw new Error(kind === "person" ? "棚にこの作者はいません" : "棚にこのシリーズはありません");
      return head;
    },
  });
  const shelfId = shelfHead.data?.id ?? null;
  const shelfEntityEntry = useMemo(
    () => shelfHead.data ? (kind === "person" ? shelfPersonEntry(shelfHead.data) : shelfSeriesEntry(shelfHead.data)) : undefined,
    [kind, shelfHead.data],
  );
  const entity = { data: shelfEntityEntry, isLoading: shelfHead.isLoading, error: shelfHead.error, refetch: shelfHead.refetch };
  const assetUrl = shelfFileUrl;
  // 多作の作者は 1 回の要求で返せる数より多くの作品を持つので、固定の枠で黙って
  // 打ち切らず、ページを分けてたどる。
  const works = useInfiniteQuery({
    ...boundedInfiniteListOptions,
    queryKey: ["entity-works", kind, source, key, workQuery, activeTags, sortBy, sortOrder, pageSize, numberedPages ? pageParam : 0, shelfId],
    queryFn: ({ pageParam: cursor }): Promise<{ items: ShelfEntry[]; nextCursor: string | null; totalEstimate: number | null }> => searchShelf({
        text: workQuery || null,
        tagsInclude: activeTags.length ? activeTags : null,
        limit: pageSize,
        cursor,
        offset: numberedPages ? (pageParam - 1) * pageSize : null,
        sortBy,
        sortOrder,
      }, kind === "person" ? { person: shelfId } : { series: shelfId }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage, allPages) => {
      const cursor = lastPage.items.length ? lastPage.nextCursor : null;
      return cursor && !allPages.slice(0, -1).some((page) => page.nextCursor === cursor) ? cursor : undefined;
    },
    // 一覧全体を spinner に置き換えると、ページの高さが一気に縮み、ブラウザーがスクロール位置を
    // 一緒に詰めていた。そのためページを変えるたびにプロフィールの先頭へ落とされていた。
    // 前のページを残せば形が動かない。
    placeholderData: keepPreviousData,
    enabled: tab === "works" && Boolean(shelfId),
  });
  // シリーズの検索には専用の URL のキーを使う。`q` は作品のタブのもの。分けておけば、
  // 絞り込んだシリーズのリンクをたどっても、作者の作品が関連度の検索に変わらない。
  const rawSeriesQuery = urlParams.get("series_q");
  const seriesQuery = (rawSeriesQuery ?? "").trim().slice(0, 200);
  const serverSeriesQuery = seriesQuery;
  const [storedSeriesSort, setStoredSeriesSort] = useLocalStorage<unknown>({
    key: "piep.library-entity-sort.series",
    defaultValue: "work_count",
    getInitialValueInEffect: false,
  });
  const [storedSeriesSortOrder, setStoredSeriesSortOrder] = useLocalStorage<unknown>({
    key: "piep.library-entity-sort-order.series",
    defaultValue: null,
    getInitialValueInEffect: false,
  });
  const seriesSortBy = parseEntitySortBy(urlParams.get("series_sort") ?? storedSeriesSort);
  const seriesSortOrder = parseSortOrder(
    urlParams.get("series_order"),
    urlParams.has("series_sort")
      ? defaultSortOrderFor(seriesSortBy)
      : parseSortOrder(storedSeriesSortOrder, defaultSortOrderFor(seriesSortBy)),
  );
  const [seriesInput, setSeriesInput] = useState(seriesQuery);
  const latestParams = useRef(urlParams);
  latestParams.current = urlParams;
  // 作品の検索欄。**URL を直に握らせない。**
  //
  // ここだけ `onChange` が毎打鍵で `history.replaceState` と IPC を撃っていた。
  // 日本語では変換中の中間状態（`a` `ao` `あ` `あお` …）まで一つずつ飛ぶうえ、
  // 制御値を変換の途中で差し戻すので、WebView2 では変換そのものが切れることが
  // ある。隣のシリーズ検索は最初からこの形で、同じ画面で作りが割れていた。
  const [workInput, setWorkInput] = useState(workQuery);
  const workComposing = useRef(false);
  const workWriteTimer = useRef<number | null>(null);
  const cancelWorkWrite = () => {
    if (workWriteTimer.current === null) return;
    window.clearTimeout(workWriteTimer.current);
    workWriteTimer.current = null;
  };
  const scheduleWorkQuery = (value: string) => {
    setWorkInput(value);
    cancelWorkWrite();
    // 変換中は確定していない。確定を待ってから書く。
    if (workComposing.current) return;
    workWriteTimer.current = window.setTimeout(() => {
      workWriteTimer.current = null;
      patchUrl({ q: value.trim().slice(0, 200) });
    }, 260);
  };
  const clearWorkQuery = () => {
    cancelWorkWrite();
    setWorkInput("");
    patchUrl({ q: "" });
  };
  const seriesWriteTimer = useRef<number | null>(null);
  const cancelSeriesWrite = () => {
    if (seriesWriteTimer.current === null) return;
    window.clearTimeout(seriesWriteTimer.current);
    seriesWriteTimer.current = null;
  };
  const paramsWithSeriesQuery = (value: string) => {
    const bounded = value.trim().slice(0, 200);
    const next = new URLSearchParams(latestParams.current);
    if (bounded) next.set("series_q", bounded); else next.delete("series_q");
    return next;
  };
  const writeSeriesQuery = (value: string) => {
    const next = paramsWithSeriesQuery(value);
    if (next.toString() !== latestParams.current.toString()) setUrlParams(next, { replace: true });
  };
  const onSeriesQueryChange = (value: string) => {
    setSeriesInput(value);
    cancelSeriesWrite();
    seriesWriteTimer.current = window.setTimeout(() => {
      seriesWriteTimer.current = null;
      writeSeriesQuery(value);
    }, 260);
  };
  const clearSeriesQuery = () => {
    cancelSeriesWrite();
    setSeriesInput("");
    writeSeriesQuery("");
  };
  const setSeriesSort = (nextSort: EntitySortBy, nextOrder: LibrarySortOrder) => {
    // 検索語の確定を待たずに並べ替えても、二つを一回の URL 更新で反映する。
    cancelSeriesWrite();
    setStoredSeriesSort(nextSort);
    setStoredSeriesSortOrder(nextOrder);
    const next = paramsWithSeriesQuery(seriesInput);
    if (nextSort === "work_count" && nextOrder === defaultSortOrderFor(nextSort)) next.delete("series_sort");
    else next.set("series_sort", nextSort);
    if (nextOrder === defaultSortOrderFor(nextSort)) next.delete("series_order");
    else next.set("series_order", nextOrder);
    setUrlParams(next, { replace: true });
  };
  useEffect(() => {
    cancelSeriesWrite();
    setSeriesInput((current) => current === seriesQuery ? current : seriesQuery);
    // 長すぎる・空の deep link は、履歴の段を増やさずに正規の形にする。
    const canonical = seriesQuery || null;
    if (rawSeriesQuery === canonical) return;
    const next = new URLSearchParams(latestParams.current);
    if (canonical) next.set("series_q", canonical); else next.delete("series_q");
    setUrlParams(next, { replace: true });
  }, [rawSeriesQuery, seriesQuery, setUrlParams]);
  useEffect(() => () => cancelSeriesWrite(), []);
  useEffect(() => () => cancelWorkWrite(), []);
  // 戻る・保存した検索の復元など、URL が外から変わったときは手元を合わせる。
  useEffect(() => {
    if (workWriteTimer.current === null && !workComposing.current) setWorkInput(workQuery);
  }, [workQuery]);

  // この作者が何を書き、誰と書いているか。平らな作品一覧では分からない 2 つのこと。
  // 続きはすべて中身を問わない keyset の cursor で読む。多作の作者は以前の 200 件の枠を
  // 超えて進め、上限はほかの無限一覧と同じ、メモリ上の安全のための明示の打ち切り。
  const authorSeries = useInfiniteQuery({
    ...boundedInfiniteListOptions,
    queryKey: ["entity-series", source, key, serverSeriesQuery, seriesSortBy, seriesSortOrder, shelfId],
    queryFn: async ({ pageParam: cursor }): Promise<{ items: EntityFacet[]; nextCursor: string | null; total: number }> => {
      if (shelfId) {
        const page = await shelfPersonSeries(shelfId, {
          query: serverSeriesQuery || null,
          sort: seriesSortBy,
          order: seriesSortOrder,
          offset: cursor ? Number(cursor) : 0,
          limit: ENTITY_SERIES_PAGE_SIZE,
        });
        return { items: page.items.map(shelfSeriesFacet), nextCursor: page.next === null ? null : String(page.next), total: page.total };
      }
      return { items: [] as EntityFacet[], nextCursor: null, total: 0 };
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage, allPages) => {
      const cursor = lastPage.nextCursor;
      return cursor && !allPages.slice(0, -1).some((page) => page.nextCursor === cursor) ? cursor : undefined;
    },
    // debounce した検索は query key を変える。打鍵の合間に全高の読み込み表示を挟まず、
    // 代わりが届くまで描いてある一覧を残す。
    placeholderData: keepPreviousData,
    // **タブを開くまで待たない。** 見出しの件数はこの問い合わせの `total` から
    // 出しているので、開いてから取りに行くと数字が遅れて現れる。1ページ分
    // （60件）は開いたときに要るものでもあるので、先に取っておけば
    // タブの中身も待たされない。
    enabled: kind === "person" && Boolean(shelfId),
    staleTime: 5 * 60_000,
  });
  // この作者・このシリーズの作品を 1 件でも含むコレクション。詳細から、
  // それが関わっているまとまりへ直接辿れるようにする。**作者にしか無いと、
  // 同じ画面で作りが割れる。**
  const entityCollections = useQuery({
    queryKey: ["collections-for-entity", kind, source, key, shelfId],
    queryFn: () => shelfEntityCollections(kind, shelfId!),
    enabled: Boolean(shelfId),
    staleTime: 60_000,
  });
  const [storedCollectionSort, setStoredCollectionSort] = useLocalStorage<unknown>({
    key: "piep.library-collection-sort",
    defaultValue: "created_at",
    getInitialValueInEffect: false,
  });
  const [storedCollectionSortOrder, setStoredCollectionSortOrder] = useLocalStorage<unknown>({
    key: "piep.library-collection-sort-order",
    defaultValue: null,
    getInitialValueInEffect: false,
  });
  const collectionSortBy = parseCollectionSortBy(urlParams.get("collection_sort") ?? storedCollectionSort);
  const collectionSortOrder = parseSortOrder(
    urlParams.get("collection_order"),
    urlParams.has("collection_sort")
      ? defaultSortOrderFor(collectionSortBy)
      : parseSortOrder(storedCollectionSortOrder, defaultSortOrderFor(collectionSortBy)),
  );
  const sortedEntityCollections = useMemo(
    () => sortCollections(entityCollections.data ?? [], collectionSortBy, collectionSortOrder),
    [collectionSortBy, collectionSortOrder, entityCollections.data],
  );
  const setCollectionSort = (nextSort: CollectionSortBy, nextOrder: LibrarySortOrder) => {
    setStoredCollectionSort(nextSort);
    setStoredCollectionSortOrder(nextOrder);
    const next = new URLSearchParams(urlParams);
    if (nextSort === "created_at" && nextOrder === defaultSortOrderFor(nextSort)) next.delete("collection_sort");
    else next.set("collection_sort", nextSort);
    if (nextOrder === defaultSortOrderFor(nextSort)) next.delete("collection_order");
    else next.set("collection_order", nextOrder);
    setUrlParams(next, { replace: true });
  };
  const entityTags = useQuery({
    queryKey: ["entity-tags", kind, source, key, shelfId],
    queryFn: () => shelfEntityTags(kind, shelfId!),
    enabled: Boolean(shelfId),
    staleTime: 5 * 60_000,
  });
  const versions = useQuery({
    queryKey: ["entity-versions", kind, source, key, shelfId],
    queryFn: () => Promise.resolve(shelfHead.data ? shelfEntityVersions(shelfHead.data) : []),
    enabled: tab === "history" && Boolean(shelfId),
  });
  const profileJson = useQuery({
    queryKey: ["entity-json", kind, source, key, shelfId],
    queryFn: async () => {
      const head = shelfHead.data;
      const raw = head?.snapshot ? await shelfEntityOriginal(head.id, head.snapshot) : null;
      return raw ? JSON.parse(raw) as Record<string, unknown> : null;
    },
    enabled: Boolean(entity.data),
  });
  const target = useQuery({
    // 棚と更新の画面と同じ名前空間にする。単数形のキーは見た目は整うが ["update-targets"] と
    // 前方一致しないので、ここで監視を入れても、それらの画面は古い状態のままになった
    // (逆も同じ)。
    queryKey: ["update-targets", kind, source, key, shelfId],
    queryFn: () => getUpdateTarget<UpdateTarget>(kind === "person" ? "author" : "series", source, key),
    enabled: Boolean(shelfId),
  });
  const displayName = useMemo(() => entity.data ? (kind === "person" ? (entity.data as PersonEntry).displayName : (entity.data as SeriesEntry).title) : "", [entity.data, kind]);
  const refreshMutation = useMutation({
    mutationFn: async () => {
      if (!runtime) return {};
      return refreshEntityProfile({ entityType: kind, source, sourceKey: key, force: true });
    },
    onSuccess: () => { notifications.show({ color: "green", message: "プロフィールを更新しました" }); invalidateShelf(queryClient); },
    onError: (error) => notifications.show({ color: "red", title: "更新できません", message: errorMessage(error) }),
  });
  const targetMutation = useMutation({
    mutationFn: async (enabled: boolean) => {
      if (!runtime) return;
      await upsertUpdateTarget({ targetType: kind === "person" ? "author" : "series", source, sourceKey: key, displayName, enabled, metadataJson: null });
    },
    onSuccess: () => { invalidateShelf(queryClient); notifications.show({ color: "green", message: "更新監視を変更しました" }); },
    onError: (error) => notifications.show({ color: "red", title: "更新監視を変更できません", message: errorMessage(error) }),
  });
  const [checkingSource, setCheckingSource] = useState(false);
  const checkSource = async () => {
    if (checkingSource) return;
    setCheckingSource(true);
    try {
      await runSingleCheck({ kind: kind === "person" ? "author" : "series", source, sourceKey: key, label: displayName }, () => navigate("/updates"));
    } finally { setCheckingSource(false); }
  };
  const workItems = useMemo(() => {
    const seen = new Set<number | string>();
    return works.data?.pages.flatMap((page) => page.items.filter((work) => {
      if (seen.has(work.id)) return false;
      seen.add(work.id);
      return true;
    })) ?? [];
  }, [works.data?.pages]);
  const pendingRevisions = useQuery({ queryKey: ["pending-revisions"], queryFn: listPendingRevisionsCommand, staleTime: 30_000 });
  const pendingRevisionIds = useMemo(() => new Set((pendingRevisions.data ?? []).map((entry) => entry.work)), [pendingRevisions.data]);
  const selection = useWorkSelection(workItems);
  const leaveSelection = selection.leave;
  // 別の作者・別のタブへ移ったら、見えていない作品を選んだままにしない。
  useEffect(() => leaveSelection(), [leaveSelection, shelfId, tab]);
  const worksAtCacheLimit = !numberedPages
    && (works.data?.pages.length ?? 0) >= INFINITE_LIST_MAX_PAGES
    && Boolean(works.hasNextPage);
  const authorSeriesItems = useMemo(() => {
    const seen = new Set<string>();
    return authorSeries.data?.pages.flatMap((page) => page.items.filter((series) => {
      const identity = `${series.source}\0${series.sourceKey}`;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    })) ?? [];
  }, [authorSeries.data?.pages]);
  const authorSeriesTotal = authorSeries.data?.pages[0]?.total ?? null;
  const authorSeriesAtCacheLimit = (authorSeries.data?.pages.length ?? 0) >= INFINITE_LIST_MAX_PAGES
    && Boolean(authorSeries.hasNextPage);

  // 動かすのはこの 1 回だけ。指定したページの行が届き、描かれたのと同じフレームで行う。
  const showingRequestedPage = !works.isPlaceholderData && !works.isFetching;
  // `pageParam` は、落ち着いたかの flag とともに依存に入れる。キャッシュ済みのページは
  // 要求したのと同じ描画で落ち着くので flag が変わらず、flag だけを見る effect は走らない。
  const listIdentity = `${kind}\0${source}\0${key}\0${urlParams.toString()}`;
  const scrollToTabs = useCallback(() => scrollRegionIntoView(tabsRef.current), []);
  useSpendPendingPageScroll(pageScroll, showingRequestedPage, listIdentity, scrollToTabs);
  // 作品と同じ視線の始点にする。操作列の高さを決め打ちせず、実際の
  // 保存元表示（pixiv など）の上辺へ表紙を合わせる。
  useLayoutEffect(() => {
    if (kind !== "series") return;
    const hero = entityHeroRef.current;
    const marks = entityMarksRef.current;
    const cover = seriesCoverRef.current;
    if (!hero || !marks || !cover || !entity.data) return;
    const align = () => {
      // 表紙には前回の測定値が margin として入っている。描画位置からその値を引き、
      // ResizeObserver が繰り返し走っても 0 との間で行き来せず、ずらしていない原点を測り続ける。
      const appliedMargin = Number.parseFloat(getComputedStyle(cover).marginTop) || 0;
      const coverOrigin = cover.getBoundingClientRect().top - appliedMargin;
      const offset = Math.max(0, marks.getBoundingClientRect().top - coverOrigin);
      const value = `${Math.round(offset)}px`;
      if (hero.style.getPropertyValue("--series-cover-mark-offset") !== value) {
        hero.style.setProperty("--series-cover-mark-offset", value);
      }
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(hero);
    observer.observe(marks);
    window.addEventListener("resize", align);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", align);
    };
  }, [entity.data, kind]);

  if (entity.isLoading) return <div className="page"><LoadingState /></div>;
  if (entity.error || !entity.data) return <div className="page"><ErrorState error={entity.error ?? "情報がありません"} retry={() => entity.refetch()} /></div>;
  const entry = entity.data;
  // シリーズで知りたいのは日付ではなく「何話取りこぼしているか」である。
  // 数が合っているときは差を出さない - そこに情報は無い。
  const seriesEntry = kind === "series" ? (entry as SeriesEntry) : null;
  const publishedCount = seriesEntry?.publishedContentCount ?? null;
  const localCount = entry.workCount ?? 0;
  const missingCount = publishedCount === null ? 0 : Math.max(0, publishedCount - localCount);
  const profileData = (profileJson.data ?? {}) as Record<string, any>;
  const profileStats = profileData.stats as Record<string, unknown> | undefined;
  const coverPath = entry.coverPath;
  const avatarPath = kind === "person" ? (entry as PersonEntry).iconPath : coverPath;
  // 保存元が画像を持ちうるのに置かれていない場合は、保存元と同じく一枚の絵で
  // 示す。概念そのものが無い保存元は、今までどおり記号のまま。人物に限るのは、
  // あの一枚がプロフィール画像の代わりであって表紙の代わりではないからである。
  const noImage = kind === "person" && !avatarPath && getProvider(source).hasProfileImages;
  const sourceProfileUrl = sourceUrl(source, key, kind);
  const profileLinks = kind === "person" ? profileLinkList(parseLinks((entry as PersonEntry).linksJson), sourceProfileUrl) : [];
  // 「開く」には行き先が2つある。アプリ内なら内蔵ブラウザで開き、そのまま
  // 保存へ進める。外部なら普段のブラウザ（ログイン済みの環境）で開く。
  const openSourceExternally = async () => {
    const url = sourceProfileUrl;
    if (!url) return;
    await openExternalUrl(url);
  };
  const openSourceInApp = () => {
    const url = sourceProfileUrl;
    if (!url) return;
    navigate(`/save/${source}?url=${encodeURIComponent(url)}`);
  };
  const exportZip = async () => {
    if (!runtime) return notifications.show({ color: "piep", message: "書き出しはデスクトップアプリで利用できます" });
    // 作品だけを写した棚の部分写し（フォルダー一つ）。設定の復元から取り込める。
    try {
      const directory = await openSingleDialog({ directory: true, title: "アーカイブの書き出し先" });
      if (!directory) return;
      const written = await shelfExportEntityArchive(kind, source, key, directory, displayName || key);
      notifications.show({ color: "green", title: `${formatNumber(written.works)}作品を書き出しました`, message: written.path });
    }
    catch (error) { notifications.show({ color: "red", title: "書き出しに失敗しました", message: errorMessage(error) }); }
  };
  const checkLabel = kind === "person" ? "いま新作・改稿を確認" : "いま新作を確認";
  const entityActions = [
    { key: "check", label: "新作を確認", hint: checkLabel, icon: Icons.checkNow, text: true, disabled: !runtime, loading: checkingSource, onClick: () => { void checkSource(); } },
    { key: "refresh", label: "情報を更新", icon: Icons.retry, disabled: !runtime, loading: refreshMutation.isPending, onClick: () => refreshMutation.mutate() },
    { key: "in-app", label: "アプリ内で開く", icon: Icons.inAppBrowser, onClick: openSourceInApp },
    { key: "browser", label: "ブラウザで開く", icon: Icons.externalLink, onClick: openSourceExternally },
    { key: "archive", label: "アーカイブ", icon: Icons.archive, disabled: !runtime, onClick: exportZip },
  ];
  const watching = targetMutation.isPending ? targetMutation.variables : target.data?.enabled ?? false;
  const actions = (
    <Box className="entity-hero__actions">
      <ActionBar
        label={`${displayName}の操作`}
        items={entityActions}
        leading={(
          <Tooltip label={kind === "person" ? "新しい作品と改稿を監視します" : "シリーズの続きを監視します"}>
            <Button
              className="action-bar__item watch-switch"
              variant="default"
              role="switch"
              aria-checked={watching}
              aria-label="新作と改稿の監視"
              data-state={watching ? "watching" : target.data ? "paused" : "off"}
              disabled={!runtime || targetMutation.isPending || target.isLoading}
              leftSection={<Icons.watch size={IconSize.menu} />}
              onClick={() => targetMutation.mutate(!watching)}
            >
              <span>{watching ? "監視中" : target.data ? "停止中" : "監視する"}</span>
            </Button>
          </Tooltip>
        )}
      />
    </Box>
  );
  const filtered = Boolean(workQuery || activeTags.length);
  const shownWorks = filtered ? works.data?.pages[0]?.totalEstimate ?? null : localCount;

  return (
    <div className="page page--contained entity-page">
      {/* 素の一覧を開くのではなく、一覧へ戻る。検索・並び順・来た行はすべて 1 つ前の項目に
          残っていて、まっさらな複製を push すると捨ててしまう。 */}
      <Breadcrumbs mb="md"><Anchor component="button" type="button" size="sm" onClick={() => returnTo(`/library?tab=${kind === "person" ? "people" : "series"}`)}>{kind === "person" ? "作者・クリエイター" : "シリーズ"}</Anchor><Text size="sm" c="dimmed">{displayName}</Text></Breadcrumbs>
      <Card ref={entityHeroRef} className="entity-hero" data-kind={kind} padding={0}>
        {kind === "person" && coverPath && <Box className="entity-hero__banner"><Image src={assetUrl(coverPath)} alt={`${displayName}のヘッダー画像`} /></Box>}
        <Box className="entity-hero__body">
          <Box className="entity-hero__primary">
            {/* 操作は人物情報とは別の段として扱う。作者名のまとまりをアイコンの
                中央へ置いても、ヘッダーの有無で操作やアイコンが動かない。 */}
            {kind === "person" && actions}
            <Group align="flex-start" wrap="nowrap" miw={0} className="entity-hero__identity">
              {kind === "person"
                ? <Avatar className="entity-hero__avatar" src={assetUrl(avatarPath)} size={112} radius="xl" color="piep">{noImage ? <NoImageMark /> : <Icons.person size={IconSize.avatar} />}</Avatar>
                : <Box ref={seriesCoverRef} className="entity-hero__series-cover">{avatarPath ? <Image src={assetUrl(avatarPath)} alt={`${displayName}の表紙`} fit="contain" /> : <Icons.series size={IconSize.avatar} />}</Box>}
              <Stack gap={7} miw={0} align="flex-start" className="entity-hero__identity-copy">
                {/* 作品と同じく、印と操作を同じ段に置く。操作だけの段を立てると左が空く。 */}
                <div className="entity-hero__toprow">
                  <Box ref={entityMarksRef}><ProviderMark provider={source} /></Box>
                  {kind === "series" && actions}
                </div>
                <Title order={1} className="entity-hero__title">{displayName}</Title>
                {seriesEntry?.author && (
                  <Anchor component="button" type="button" className="entity-hero__author" aria-label={`作者 ${seriesEntry.author.name}を開く`} onClick={() => navigate(`/people/${seriesEntry.author!.source}/${encodeURIComponent(seriesEntry.author!.sourceKey)}`)}>
                    <Avatar src={seriesEntry.author.iconPath ? assetUrl(seriesEntry.author.iconPath) : null} size={22} radius="xl">{getProvider(source).hasProfileImages ? <NoImageMark /> : <Icons.person size={IconSize.inline} />}</Avatar>
                    <span>{seriesEntry.author.name}</span>
                  </Anchor>
                )}
                {/* かつてここには「更新 …」と出ていたが、指していたのは取得元での更新では
                    なく piep の行が書き換わった日だった。読む側には区別がつかない。
                    取得元の話をしないなら、手元の言葉で言う。確認していなければ何も出さない。 */}
                <div className="entity-hero__facts">
                  <b>{seriesEntry ? missingCount > 0 ? `手元 ${formatNumber(localCount)}話 / 取得元 ${formatNumber(publishedCount ?? 0)}話` : `${formatNumber(localCount)}話` : `${formatNumber(localCount)}作品`}</b>
                  {missingCount > 0 && <Badge variant="light" color="orange">未保存 {formatNumber(missingCount)}</Badge>}
                  {seriesEntry && typeof seriesEntry.isConcluded === "boolean" && <Badge variant="light" color={seriesEntry.isConcluded ? "gray" : "piep"}>{seriesEntry.isConcluded ? "完結" : "連載中"}</Badge>}
                  <span>{formatNumber(entry.totalTextLength)}字</span>
                  {entry.latestSavedAt && <span>最終保存 {formatDate(entry.latestSavedAt)}</span>}
                  {entry.lastCheckedAt && <span>{formatFreshness(entry.lastCheckedAt)}に確認</span>}
                </div>
                {/* プロフィールは 1 行のものから、更新履歴や販売先のリンクが何画面も続くものまである。
                    開いたままだと長いものは、このページの目的である作品を画面の下へ追いやっていた。 */}
                {entry.description && <ExpandableText className="entity-description" maw={860} lines={2} label={kind === "person" ? "プロフィール" : "概要"}>{entry.description}</ExpandableText>}
                {profileLinks.length > 0 && <Group gap={6} className="profile-links">{profileLinks.map((url) => { const brand = externalBrand(url); return <Button key={url} className="profile-link" style={{ "--profile-link-color": brand.color }} variant="default" aria-label={`${brand.label}をブラウザで開く`} onClick={() => openExternalUrl(url)}><ExternalServiceMark url={url} /><Text component="span" size="xs" c="dimmed" className="profile-link__value">{profileLinkValue(url)}</Text></Button>; })}</Group>}
              </Stack>
            </Group>
          </Box>
          {seriesEntry && localCount > 0 && (
            <GroupContinue kind="series" group={shelfId}>
              {missingCount > 0 && <Tooltip label="「保存」の画面でこのシリーズを開きます"><Button variant="default" leftSection={<Icons.collect size={IconSize.menu} />} onClick={openSourceInApp}>未保存の{formatNumber(missingCount)}話を保存</Button></Tooltip>}
            </GroupContinue>
          )}
        </Box>
      </Card>

      {!runtime && <Box mt="md"><Note>プレビューではデモプロフィールを表示しています。</Note></Box>}
      <div ref={tabsRef}>
          {/* パネルは隠すのではなく取り外す。mount したままのパネルは、ページのスクロール要素に
              結び付いた virtualizer を持ち続ける。表示すると virtualizer が付き直り、持っていた
              位置へページを引きずる。隠れていたのはページが一番短いときなので、その位置は先頭。 */}
          <Tabs value={tab} onChange={setTab} keepMounted={false}>
            <div className="library-view-row entity-view-row">
            <Tabs.List>
              <Tabs.Tab value="works"><TabLabel count={shownWorks}>作品</TabLabel></Tabs.Tab>
              {kind === "person" && <Tabs.Tab value="series"><TabLabel count={authorSeriesTotal}>シリーズ</TabLabel></Tabs.Tab>}
              {entityCollections.data && entityCollections.data.length > 0 && <Tabs.Tab value="collections"><TabLabel count={entityCollections.data.length}>コレクション</TabLabel></Tabs.Tab>}
              <Tabs.Tab value="history">履歴</Tabs.Tab>
              <Tabs.Tab value="json">保存データ</Tabs.Tab>
            </Tabs.List>
            {/* 場所は変えず、使わない道具だけ隠す。タブを切り替えても段の高さと並びは動かない。 */}
            <div className="library-view-row__controls">
              <Tools hidden={tab !== "works"}><PagingModeToggle scope="entity" /></Tools>
              <Tools hidden={tab === "history" || tab === "json"}>
                <Select
                  className="library-toolbar__sort"
                  value={tab === "series" ? sortChoice(seriesSortBy, seriesSortOrder) : tab === "collections" ? sortChoice(collectionSortBy, collectionSortOrder) : sortChoice(sortBy, sortOrder)}
                  onChange={(value) => {
                    const choice = parseSortChoice(value);
                    if (!choice) return;
                    if (tab === "series") return setSeriesSort(parseEntitySortBy(choice.key), choice.order);
                    if (tab === "collections") return setCollectionSort(parseCollectionSortBy(choice.key), choice.order);
                    setStoredWorkSort(choice.key);
                    setStoredWorkSortOrder(choice.order);
                    patchUrl({
                      sortBy: parseEntityWorkSort(choice.key, defaultWorkSort, kind, Boolean(workQuery)),
                      sortOrder: choice.order,
                    });
                  }}
                  data={tab === "series" ? ENTITY_SORT_OPTIONS : tab === "collections" ? COLLECTION_SORT_OPTIONS : workSortOptions}
                  maxDropdownHeight={360}
                  leftSection={<Icons.sort size={IconSize.menu} />}
                  aria-label={tab === "series" ? "作者のシリーズの並び順" : tab === "collections" ? "コレクションの並び順" : "並び順"}
                  allowDeselect={false}
                />
                <SegmentedControl
                  className="view-mode-switch"
                  value={view}
                  onChange={(value) => setView(parseViewMode(value))}
                  data={[
                    { value: "gallery", label: <Tooltip label="ギャラリー"><Icons.viewGrid size={IconSize.menu} aria-label="ギャラリー表示" /></Tooltip> },
                    { value: "compact", label: <Tooltip label="リスト"><Icons.viewList size={IconSize.menu} aria-label="リスト表示" /></Tooltip> },
                  ]}
                  aria-label="表示形式"
                />
              </Tools>
              <Tools hidden={tab !== "works"}>
                <Button variant="default" className="library-view-row__select" aria-label={selection.active ? "複数選択を終了" : "複数選択"} aria-pressed={selection.active} leftSection={<Icons.select size={IconSize.menu} />} onClick={() => { if (selection.active) selection.leave(); else selection.setActive(true); }}>選択</Button>
              </Tools>
            </div>
            </div>
            <Tabs.Panel value="works" pt={0}>
              <Stack gap="sm">
                {/* 作風のメモ。作者のときだけ、設定してあるときだけ出る。 */}
                {kind === "person" && <AuthorAssist source={source} personKey={key} />}
                <div className="entity-filter-row">
                  <TextInput
                    className="entity-filter-row__search"
                    value={workInput}
                    onChange={(event) => scheduleWorkQuery(event.currentTarget.value)}
                    onCompositionStart={() => { workComposing.current = true; cancelWorkWrite(); }}
                    onCompositionEnd={(event) => { workComposing.current = false; scheduleWorkQuery(event.currentTarget.value); }}
                    leftSection={<Icons.search size={IconSize.menu} />}
                    rightSection={workInput ? <ActionIcon variant="subtle" color="gray" size="sm" aria-label="検索語を消す" onClick={clearWorkQuery}><Icons.cancel size={IconSize.inline} /></ActionIcon> : null}
                    placeholder={`${displayName}の作品を検索`}
                    aria-label={`${displayName}の作品を検索`}
                    maxLength={200}
                  />
                {(entityTags.data?.length ?? 0) > 0 && (
                  <TagFilterBar
                    tags={entityTags.data ?? []}
                    active={activeTags}
                    onToggle={toggleTag}
                    onClear={() => patchUrl({ tags: [] })}
                  />
                )}
                </div>
              </Stack>
              {pageLimitNotice && (
                <Alert color="yellow" title="ページ番号を調整しました" role="status" mt="md">
                  負荷を抑えるため、直接開けるのは{maxDirectPage}ページ目までです。それより先は「自動」で続きを読み込むか、作品検索・タグで対象を狭めてください。
                </Alert>
              )}
              <Box mt="md">
                {works.isLoading ? <LoadingState /> : works.error ? <ErrorState error={works.error} retry={() => works.refetch()} /> : workItems.length ? (
                  <>
                    <VirtualizedWorkList items={workItems} view={view} selectionMode={selection.active} selected={selection.ids} onSelect={selection.toggle} revisedIds={pendingRevisionIds} />
                    <ListPager
                      scope="entity"
                      hasNext={Boolean(works.hasNextPage) && !worksAtCacheLimit}
                      loading={works.isFetchingNextPage || works.isFetching}
                      loaded={workItems.length}
                      total={works.data?.pages[0]?.totalEstimate ?? null}
                      onLoad={() => works.fetchNextPage()}
                      endMessage={worksAtCacheLimit
                        ? searchingByRelevance
                          ? `メモリ使用量を抑えるため${formatNumber(workItems.length)}件で停止しました。検索条件を絞ると続きへ到達できます。`
                          : `メモリ使用量を抑えるため${formatNumber(workItems.length)}件で停止しました。「ページ番号」に切り替えると続きへ移動できます。`
                        : undefined}
                      pages={{
                        current: pageParam,
                        size: pageSize,
                        onGoTo: setPage,
                        maxDirectPage,
                        limitNotice: pageLimitNotice,
                        unavailableReason: searchingByRelevance
                          ? "関連度順はページ番号で移動できません。並び順を選ぶとページ番号が使えます。"
                          : null,
                      }}
                    />
                  </>
                ) : workQuery || activeTags.length ? (
                  <EmptyState
                    icon={Icons.search}
                    title="条件に合う作品がありません"
                    description="検索語やタグを減らしてください。"
                    action={<Button variant="light" onClick={() => patchUrl({ q: "", tags: [] })}>絞り込みを解除</Button>}
                  />
                ) : <EmptyState icon={Icons.read} title="保存作品がありません" description="「保存」の画面でこのページを開き、作品を取り込んでください。" action={<Button onClick={() => navigate(`/save/${source}`)}>「保存」の画面を開く</Button>} />}
              </Box>
            </Tabs.Panel>
            {kind === "person" && (
              <Tabs.Panel value="series" pt={0} aria-busy={authorSeries.isFetching}>
                <Stack gap="md">
                  <TextInput
                    value={seriesInput}
                    onChange={(event) => onSeriesQueryChange(event.currentTarget.value)}
                    leftSection={<Icons.search size={IconSize.menu} />}
                    rightSection={seriesInput ? <ActionIcon variant="subtle" color="gray" size="sm" aria-label="シリーズの検索語を消す" onClick={clearSeriesQuery}><Icons.cancel size={IconSize.inline} /></ActionIcon> : null}
                    aria-label="この作者のシリーズを検索"
                    placeholder="シリーズの名前・説明を検索"
                    maxLength={200}
                  />
                  {authorSeries.isFetching && !authorSeries.isFetchingNextPage && !authorSeries.isLoading
                    ? <Text size="xs" c="dimmed" role="status">シリーズを検索しています</Text>
                    : null}
                  {authorSeries.isLoading ? <LoadingState /> : authorSeries.error && authorSeriesItems.length === 0 ? <ErrorState error={authorSeries.error} retry={() => authorSeries.refetch()} /> : authorSeriesItems.length > 0 ? (
                    <>
                      {authorSeries.isFetchNextPageError && (
                        <Alert color="red" title="シリーズの続きを読み込めません" role="alert">
                          <Stack gap="xs">
                            <Text size="sm">ライブラリが更新され、続きの位置が分からなくなったようです。表示中のシリーズはそのまま残しています。</Text>
                            <Group gap="xs">
                              <Button size="xs" variant="default" onClick={() => authorSeries.fetchNextPage()}>もう一度試す</Button>
                              <Button size="xs" variant="default" onClick={() => queryClient.resetQueries({ queryKey: ["entity-series", source, key, serverSeriesQuery, seriesSortBy, seriesSortOrder, shelfId], exact: true })}>先頭から読み直す</Button>
                            </Group>
                          </Stack>
                        </Alert>
                      )}
                      <Text size="sm" c="dimmed" role="status" aria-live="polite">
                        {authorSeriesTotal === null
                          ? `${formatNumber(authorSeriesItems.length)}件を表示中`
                          : `${formatNumber(authorSeriesItems.length)} / ${formatNumber(authorSeriesTotal)}件を表示中`}
                      </Text>
                      <VirtualizedEntityGrid items={authorSeriesItems} kind="series" view={view} />
                      <ListPager
                        scope="entity"
                        hasNext={Boolean(authorSeries.hasNextPage) && !authorSeriesAtCacheLimit}
                        loading={authorSeries.isFetchingNextPage}
                        loaded={authorSeriesItems.length}
                        total={authorSeriesTotal}
                        onLoad={() => authorSeries.fetchNextPage()}
                        endMessage={authorSeriesAtCacheLimit
                          ? `メモリ使用量を抑えるため${formatNumber(authorSeriesItems.length)}件で停止しました。検索語を追加すると残りのシリーズへ到達できます。`
                          : undefined}
                        pages={{
                          current: 1,
                          size: ENTITY_SERIES_PAGE_SIZE,
                          onGoTo: () => undefined,
                          unavailableReason: "作者のシリーズは先頭から順に読み込みます。ページ番号では移動できません。",
                        }}
                      />
                    </>
                  ) : serverSeriesQuery ? (
                    <EmptyState icon={Icons.search} title="一致するシリーズがありません" description="検索語を短くするか、別の名前を試してください。" action={<Button variant="light" onClick={clearSeriesQuery}>検索を解除</Button>} />
                  ) : <EmptyState icon={Icons.series} title="シリーズはありません" description="この作者の保存済み作品は、どのシリーズにも属していません。" />}
                </Stack>
              </Tabs.Panel>
            )}
            <Tabs.Panel value="collections" pt={0}>
              <Stack gap="sm">
                <Text size="sm" c="dimmed">{displayName}の作品を含むコレクションです。{kind === "person" ? "ほかの作者" : "ほかのシリーズ"}の作品が一緒に入っている場合もあります。</Text>
                {entityCollections.isLoading ? <LoadingState /> : entityCollections.error ? <ErrorState error={entityCollections.error} retry={() => entityCollections.refetch()} /> : sortedEntityCollections.length === 0
                  ? <EmptyState icon={Icons.collection} title="コレクションはありません" description={`この${kind === "person" ? "作者" : "シリーズ"}の作品は、まだどのコレクションにも入っていません。`} />
                  : <div className="collection-grid" data-view={view}>{sortedEntityCollections.map((collection) => (
                      <CollectionCard key={collection.id} collection={collection} view={view} />
                    ))}</div>}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="history" pt={0}><Paper p="lg" withBorder>{versions.isLoading ? <LoadingState /> : <Timeline active={versions.data?.length ?? 0}>{versions.data?.map((version) => <Timeline.Item key={version.id} bullet={<Icons.versionHistory size={IconSize.inline} />} title={`バージョン ${version.version}`}><Text size="sm" c="dimmed">{version.changeSummary || "プロフィールを保存"}</Text><Text size="xs" c="dimmed" mt={4}>{formatDate(version.createdAt, true)}</Text></Timeline.Item>)}</Timeline>}</Paper></Tabs.Panel>
            <Tabs.Panel value="json" pt={0}>
              <div className="entity-data">
                <div className="entity-data__json">{tab !== "json" ? null : profileJson.isLoading ? <LoadingState /> : profileJson.error ? <ErrorState error={profileJson.error} retry={() => profileJson.refetch()} /> : <BoundedJsonView value={profileJson.data ?? {}} />}</div>
                <Card p="lg" className="entity-data__facts"><Text fw={700} mb="md">プロフィール情報</Text><Stack gap="sm">{profileData.account && <Meta label="アカウント" value={`@${profileData.account}`} />}{profileStats && <><Meta label="小説" value={typeof profileStats.totalNovels === "number" ? `${formatNumber(profileStats.totalNovels)}作品` : "未確認"} /><Meta label="小説シリーズ" value={typeof profileStats.totalNovelSeries === "number" ? `${formatNumber(profileStats.totalNovelSeries)}件` : "未確認"} /></>}{typeof profileData.sampleNovelCount === "number" && <Meta label="取得済み構成作品" value={`${formatNumber(profileData.sampleNovelCount)}件`} />}<Meta label="現在のバージョン" value={entry.currentVersion > 0 ? `v${entry.currentVersion}` : "なし"} /><Meta label="最終取得" value={formatDate(entry.lastFetchedAt, true)} /><Meta label="最終確認" value={formatDate(entry.lastCheckedAt, true)} /></Stack></Card>
              </div>
            </Tabs.Panel>
          </Tabs>
      </div>
      {/* 多作の作者の作品一覧は、ライブラリの一覧と同じくらい長い。 */}
      <ScrollToTop offsetBottom={selection.active ? 104 : undefined} />
      {selection.active && <WorkSelectionBar selection={selection} />}
    </div>
  );
}

/** 件数の場所はいつも取っておく。あとから届いても、隣のタブが動かない。 */
function TabLabel({ count, children }: { count: number | null; children: string }) {
  return <span className="library-tab">{children}<span className="library-tab__count">{count === null ? "" : formatNumber(count)}</span></span>;
}

function Tools({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  return <span className="library-toolbar__slot" data-inactive={hidden || undefined} inert={hidden || undefined} aria-hidden={hidden || undefined}>{children}</span>;
}

function parseEntityTab(value: string | null, kind: "person" | "series"): "works" | "series" | "collections" | "history" | "json" {
  if (value === "history" || value === "json" || value === "collections") return value;
  // シリーズの中にシリーズは無い。コレクションは作者にもシリーズにもある。
  if (value === "series" && kind === "person") return value;
  return "works";
}

function parseEntityWorkSort(
  value: unknown,
  fallback: LibrarySortBy,
  kind: "person" | "series",
  hasQuery: boolean,
): LibrarySortBy {
  if (typeof value !== "string" || !ENTITY_WORK_SORT_VALUES.has(value as LibrarySortBy)) return fallback;
  if (value === "relevance" && !hasQuery) return fallback;
  if (value === "series_order" && kind !== "series") return fallback;
  if (value === "author" && kind === "person") return fallback;
  return value as LibrarySortBy;
}

/**
 * 一段に収まるタグの数。字の幅は大きめに見積もり、右端で切れるより一つ少なく出す。
 * 幅が測れないうちは上限まで出す。
 */
function fittingTags(tags: FacetCount[], active: string[], width: number): number {
  const chip = (tag: FacetCount) => 40 + String(tag.count).length * 6
    + [...tag.name].reduce((sum, char) => sum + (char.charCodeAt(0) < 0x100 ? 7.5 : 12), 0);
  if (width <= 0) return VISIBLE_TAG_CHIPS;
  // 印・「他N件」・解除の場所を先に取る。
  let left = width - 20 - 80 - (active.length ? 90 : 0);
  let count = 0;
  while (count < Math.min(tags.length, VISIBLE_TAG_CHIPS)) {
    left -= chip(tags[count]);
    if (left < 0) break;
    count += 1;
  }
  return Math.max(1, count);
}

/**
 * この作者が使うタグを、飾りではなく絞り込みにする。
 *
 * 多作の作者のページは 1 本の平らな一覧では使えない。作品を実際に分けている軸は
 * 本人のタグなので、query を持たせてライブラリへ送らず、その場で絞り込む。
 */
function TagFilterBar({ tags, active, onToggle, onClear }: {
  tags: FacetCount[];
  active: string[];
  onToggle: (tag: string) => void;
  onClear: () => void;
}) {
  // よく使うタグに入らなくても、選んだタグは見せ続ける。そうしないと、オンにした操作が
  // カーソルの下から消える。
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    const measure = () => setWidth(bar.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);
  const visible = tags.slice(0, fittingTags(tags, active, width));
  const shown = [...visible, ...tags.filter((tag) => active.includes(tag.name) && !visible.includes(tag))];
  const rest = tags.filter((tag) => !shown.includes(tag));
  return (
    <Group ref={ref} gap={6} className="tag-filter">
      <Icons.tag size={IconSize.inline} aria-hidden style={{ opacity: 0.6 }} />
      {shown.map((tag) => (
        <Badge
          key={tag.name}
          component="button"
          type="button"
          variant={active.includes(tag.name) ? "filled" : "light"}
          color={active.includes(tag.name) ? "piep" : "gray"}
          style={{ cursor: "pointer", textTransform: "none" }}
          rightSection={<Text component="span" size="9px" opacity={0.75}>{formatNumber(tag.count)}</Text>}
          onClick={() => onToggle(tag.name)}
          aria-pressed={active.includes(tag.name)}
        >
          {tag.name}
        </Badge>
      ))}
      {rest.length > 0 && (
        <Popover width={300} position="bottom-start" withArrow shadow="md">
          <Popover.Target>
            <Badge variant="default" style={{ cursor: "pointer", textTransform: "none" }}>他{formatNumber(rest.length)}件</Badge>
          </Popover.Target>
          <Popover.Dropdown>
            <ScrollArea.Autosize mah={260}>
              <Group gap={6}>
                {rest.map((tag) => (
                  <Badge
                    key={tag.name}
                    component="button"
                    type="button"
                    variant="light"
                    color="gray"
                    style={{ cursor: "pointer", textTransform: "none" }}
                    rightSection={<Text component="span" size="9px" opacity={0.75}>{formatNumber(tag.count)}</Text>}
                    onClick={() => onToggle(tag.name)}
                  >
                    {tag.name}
                  </Badge>
                ))}
              </Group>
            </ScrollArea.Autosize>
          </Popover.Dropdown>
        </Popover>
      )}
      {active.length > 0 && <Button size="compact-xs" variant="subtle" color="gray" onClick={onClear}>タグを解除</Button>}
    </Group>
  );
}

function Meta({ label, value }: { label: string; value: string }) {
  return <Group justify="space-between" gap="md"><Text size="xs" c="dimmed">{label}</Text><Text size="xs" fw={650} ta="right">{value}</Text></Group>;
}

/**
 * プロフィールのリンクから、抜き出し元の地の文を削る。
 *
 * プロフィールはリンクを文中に書く (`twitter【https://twitter.com/name】※進捗報告`)。
 * 抽出は次の空白までを取るので、かっこと後の文が URL に入る。文字列が違うため、
 * 同じアカウントがそのままのものと尾の付いたものの 2 回出る。
 */
export function cleanProfileLink(raw: string): string | null {
  const match = /^https?:\/\/\S+/.exec(raw.trim());
  if (!match) return null;
  // URL に含まれえない最初の文字で切る。全角かっこや日本語の文字は、地の文が
  // 続いたもの。
  let url = match[0].split(/[】【〕〔）（＞＜「」『』、。※\s]/)[0];
  // 末尾の閉じかっこや文の区切り記号も、アドレスの一部ではない。
  url = url.replace(/[)\]}>,.;:!?'"｝］〉》]+$/, "");
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** 書き方が違っても、同じアカウントなら同じリンク。 */
function profileLinkIdentity(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
    return `${host}${path}`;
  } catch {
    return url.toLowerCase();
  }
}

/** 地の文を取り除いた、重複のないプロフィールのリンク。 */
export function profileLinkList(rawLinks: string[], extra: string | null): string[] {
  const seen = new Map<string, string>();
  for (const candidate of [...rawLinks, ...(extra ? [extra] : [])]) {
    const url = cleanProfileLink(candidate);
    if (!url) continue;
    const identity = profileLinkIdentity(url);
    // 最初の短い形を残す。後から出るのは尾の付いたほう。
    const existing = seen.get(identity);
    if (!existing || url.length < existing.length) seen.set(identity, url);
  }
  return [...seen.values()];
}

function parseLinks(raw: string | null): string[] {
  try { return (JSON.parse(raw ?? "[]") as unknown[]).filter((value): value is string => typeof value === "string"); }
  catch { return []; }
}

function profileLinkValue(url: string): string {
  try {
    const parsed = new URL(url);
    const path = decodeURIComponent(parsed.pathname).replace(/^\//, "").replace(/\/$/, "");
    if (/^(x\.com|twitter\.com)$/i.test(parsed.hostname.replace(/^www\./, "")) && path) return `@${path.split("/")[0]}`;
    return path ? path.replace(/^@/, "@") : parsed.hostname.replace(/^www\./, "");
  } catch { return url; }
}
