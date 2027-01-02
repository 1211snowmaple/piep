import { readingFinished, readingPercent } from "@shared/readingProgress";
import { READER_SETTINGS_KEY, READING_FONT_VARIABLE } from "./readingFont";
import { READER_FONTS } from "@shared/readerType";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActionIcon, Anchor, Badge, Box, Button, Divider, Group, Menu, Modal, NumberInput, Pagination, Paper, Popover, ScrollArea, Select, Stack, Text, Title, Tooltip } from "@mantine/core";
import { useDebouncedValue, useLocalStorage } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { Icons, IconSize, type LucideIcon } from "@/lib/icons";
import { isTyping } from "@/lib/isTyping";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBookmarks, type Bookmark } from "@shared/bookmarks";
import { atFlowEdge, atReadingEnd, currentAnchor, excerptAt, flowOffset, holdInView, holdLine, keepPlace, linePlace, lineShift, readingLength, scrollByScreen, scrollElementIntoView, scrollToAnchor, scrollToFlowOffset, scrollToStart, sharedLine, sharedPlace, steadyVerticalImages, type LinePlace, type SharedLine } from "@shared/readerAnchor";
import { HIT_ATTRIBUTE, highlightMatches } from "@shared/readerSearch";
import type { ReadingMark } from "@/types/library";
import { invalidateWorkFlagViews } from "@/features/library/workSetInvalidation";
import { clearReadingPosition, readReadingPosition, writeReadingPosition } from "@/features/library/readingShelf";
import { useAppNavigate, useAppSearchParams, useReturnTo, useRouteParams } from "@/app/router";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { ClippedTooltip } from "@/components/ClippedTooltip";
import { PdfOriginalViewer, type PdfOriginalTarget } from "@/components/PdfOriginalViewer";
import { sourceUrl } from "@/lib/providers";
import { splitSeriesTitle } from "@shared/workTitle";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { errorMessage, formatDate, formatNumber } from "@/lib/format";
import { prepareDocumentHtml } from "@/lib/content";
import { registerClosingWrite } from "@/lib/unsavedGuard";
import { useContentLinkNavigation, useLibraryLinkMarks } from "@/lib/contentLinks";
import { getIpc } from "@/services/ipc";
import { shelfEditHistory, shelfRouteWorkId, shelfSetUserState } from "@/services/shelfApi";
import { openExternalUrl } from "@/services/openerApi";
import { shelfReaderSource, type ReaderSource } from "@/features/reader/readerSource";
import { BookmarksPanel, FindPanel, HitSteps, InfoPanel, OutlinePanel, ReaderPanel, SettingsPanel } from "@/features/reader/ReaderPanels";
import { defaults, readerSettings, type ReaderSettings } from "@/features/reader/readerSettings";
import { ReaderFinish, ReaderFooter, ReaderNextUp, formatReadingTime } from "@/features/reader/ReaderNextUp";

/** 棚へ読書位置を書く間隔の下限（ミリ秒）。同じページを読んでいるあいだ。 */
const SHELF_READING_INTERVAL = 15_000;

/** 版の選択で「編集版」を表す値。数字の版番号と混ざらない印。 */
const EDITED_VERSION = "edit";

/** 右の面。 */
type Panel = "outline" | "marks" | "find" | "settings" | "next" | "info";

/** 面を本文の隣に並べる幅。これより狭ければ本文に重ねる。 */
const DOCK_MIN_WIDTH = 1040;

export default function ReaderPage() {
  const { workId } = useRouteParams("/reader/:workId");
  // 棚の作品は UUID で来る。それ以外はプレビューの見本。
  const id = shelfRouteWorkId(workId);
  const source = useMemo(() => shelfReaderSource(id), [id]);
  return <Reader source={source} />;
}

/** 読む画面。本文・目次・本文内検索・作品の頭をどこから読むかは `source` が決める。 */
function Reader({ source }: { source: ReaderSource }) {
  const navigate = useAppNavigate();
  // 本文中の「前編はこちら」から保存済みの作品へ進むと、そのまま読み続けられるよう読む画面を開く。
  const openContentLink = useContentLinkNavigation({ workRoute: (id) => `/reader/${id}` });
  // 直前の詳細画面に戻ればタブとスクロール位置を保てる。
  // 新しく開き直すと、ヘッダーの「戻る」が読む画面を指してしまう。
  const returnTo = useReturnTo();
  const [searchParams] = useAppSearchParams();
  const id = source.key;
  const validId = id !== "";
  const nativeReading = !getIpc().isPreview;
  const queryClient = useQueryClient();
  const requestedVersion = Number(searchParams.get("version"));
  const normalizedRequestedVersion = Number.isFinite(requestedVersion) && requestedVersion > 0 ? requestedVersion : null;
  const [version, setVersion] = useState<number | null>(normalizedRequestedVersion);
  const [storedSettings, setSettings] = useLocalStorage<ReaderSettings>({ key: READER_SETTINGS_KEY, defaultValue: defaults });
  const settings = useMemo(() => readerSettings(storedSettings), [storedSettings]);
  // 右の面はいつも一つだけ開く。
  const [panel, setPanel] = useState<Panel | null>(null);
  const searchOpened = panel === "find";
  // 本文の隣に面を並べられる幅があるか。縦書きは一画面の桁の数が変わるので、いつも重ねる。
  const [roomy, setRoomy] = useState(false);
  const observerRef = useRef<ResizeObserver | null>(null);
  const measureRoot = useCallback((root: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!root || typeof ResizeObserver === "undefined") return;
    observerRef.current = new ResizeObserver(([entry]) => setRoomy(entry.contentRect.width >= DOCK_MIN_WIDTH));
    observerRef.current.observe(root);
  }, []);
  // 行の並びが変わる操作（面を並べる・字の大きさを変える）の前に、読んでいた行を控える。
  const heldPlaceRef = useRef<(() => void) | null>(null);
  const [readerSearch, setReaderSearch] = useState("");
  const [debouncedReaderSearch] = useDebouncedValue(readerSearch, 180);
  // いま本文に印を入れている語。検索の窓を閉じても印は残す ―― 閉じた途端に
  // 見つけた場所が分からなくなるのでは、探した意味がない。
  const [markedTerm, setMarkedTerm] = useState("");
  const [hitIndex, setHitIndex] = useState(0);
  // 同じ一致を選び直しても、そこへ送り直すための番号。
  const [hitRequest, setHitRequest] = useState(0);
  const [zoomImage, setZoomImage] = useState<{ src: string; alt: string } | null>(null);
  const [pdfOriginal, setPdfOriginal] = useState<PdfOriginalTarget | null>(null);
  const [sourcePage, setSourcePage] = useState(1);
  const [jumpPage, setJumpPage] = useState<number | string>(1);
  const [jumpOpened, setJumpOpened] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const progressTextRef = useRef<HTMLSpanElement>(null);
  const toTopRef = useRef<HTMLButtonElement>(null);
  /** 開いた行を保つのをやめる。 */
  const releaseLineRef = useRef<(() => void) | null>(null);
  const restoredPositionRef = useRef<{ key: string; offset: number | null } | null>(null);
  const pendingBookmarkRef = useRef<{ page: number; top: number; anchor?: number } | null>(null);
  // ページを跨いで検索結果へ飛ぶとき、そのページが届くまで持っておく。
  const pendingHitRef = useRef<number | null>(null);
  // 目次から飛ぶとき、その見出しが何番目かを届くまで持っておく。
  const pendingOutlineRef = useRef<number | null>(null);
  // ページを送ったあと、届いた本文の先頭へ寄せるための印。
  const pendingPageStartRef = useRef(false);
  // ページを送った。スクロールしなくても、そのページを読書位置として書く。
  const turnedPageRef = useRef(false);
  const metadataQuery = useQuery({
    queryKey: source.head.queryKey,
    queryFn: source.head.queryFn,
    select: source.head.select,
    enabled: validId,
  });
  // 読書位置・しおりの鍵（作品の ID）。位置を戻すのも書くのも頭が届いてから。
  const readingId = metadataQuery.data?.head.id ?? null;
  // 読書位置を棚にも書く（携帯と同じ形：ページとその中の割合）。端末の記録（何行目か）は
  // この端末で開き直すための控えとして残す。棚の位置は作品に一つで今の本文のものなので、
  // 過去の版を開いている間は棚を読み書きしない。
  const shelfReading = nativeReading && version === null ? source.shelfReading ?? null : null;
  // 棚に読書中の位置があるか・開く前から読了だったかは、ページを移っても引き継ぐ。
  const shelfWrite = useMemo(() => ({
    workId: id,
    generation: undefined as string | null | undefined,
    inProgress: false,
    openedFinished: false,
    finished: false,
    /** 一覧のカードに出ている、読書中・読了の印。 */
    listed: null as ReadingMark | null,
  }), [id]);
  const shelfReadingQuery = useQuery({
    queryKey: ["shelf-reading", shelfWrite.workId, version],
    queryFn: () => shelfReading!.read(version),
    enabled: Boolean(shelfReading),
    staleTime: Infinity,
    gcTime: 0,
  });
  // 棚の位置が届くまでは位置を戻さない。ほかの端末で読み進めた位置を飛ばさない。
  const shelfReadingPending = Boolean(shelfReading) && shelfReadingQuery.isPending;
  const remoteReading = shelfReadingQuery.data?.position ?? null;
  const shelfClearedAt = shelfReadingQuery.data?.clearedAt ?? null;
  const observedGeneration = shelfReadingQuery.data?.generation;
  useEffect(() => {
    if (shelfWrite.generation !== undefined || observedGeneration === undefined) return;
    shelfWrite.generation = observedGeneration;
    shelfWrite.inProgress = Boolean(remoteReading && !remoteReading.finished);
    shelfWrite.openedFinished = Boolean(remoteReading?.finished);
    shelfWrite.finished = shelfWrite.openedFinished;
    shelfWrite.listed = shelfWrite.inProgress ? "reading" : shelfWrite.finished ? "finished" : null;
  }, [observedGeneration, remoteReading, shelfWrite]);
  const shelfQueueRef = useRef<Promise<void>>(Promise.resolve());
  const { bookmarks, add: addBookmark, remove: removeBookmark } = useBookmarks(readingId ?? id, version);
  // 作品の画面と同じ問い合わせ。反映していない下書きが残っているかだけを見る。
  const hasDraft = useQuery({
    queryKey: ["shelf-edit-history", id],
    queryFn: () => shelfEditHistory(id),
    enabled: Boolean(source.shelfReading) && validId,
    select: (history) => history.draft !== null,
  }).data ?? false;
  const contentQuery = useQuery({
    queryKey: ["reader-content-page", id, version, sourcePage - 1],
    queryFn: () => source.page(version, sourcePage - 1),
    enabled: validId,
    placeholderData: (previous) => previous,
  });
  const outlineQuery = useQuery({
    queryKey: ["reader-outline", id, version],
    queryFn: () => source.outline(version),
    enabled: validId,
    staleTime: 60_000,
  });
  const readerSearchQuery = useQuery({
    queryKey: ["reader-content-search", id, version, debouncedReaderSearch],
    queryFn: () => source.search(debouncedReaderSearch, version),
    enabled: searchOpened && debouncedReaderSearch.trim().length > 0,
  });
  /**
   * 印を付けている語が、どのページに何件あるか。
   *
   * 隣のページしか見ていなかったころは、そこに一致が無いと前後ボタンが
   * どちらも押せなくなり、**探した語の続きへ行く手立てが無くなっていた**。
   * 端末側は全ページぶんの答えを持っているので、それを頼りに次の当たりまで送る。
   * 検索窓と同じ問い合わせなので、結果を押して来たときは往復が増えない。
   */
  const markedPagesQuery = useQuery({
    queryKey: ["reader-content-search", id, version, markedTerm],
    queryFn: () => source.search(markedTerm, version),
    enabled: markedTerm.trim().length > 0,
    staleTime: 60_000,
  });
  const markedPages = useMemo(
    () => (markedPagesQuery.data ?? []).map((hit) => hit.page).sort((a, b) => a - b),
    [markedPagesQuery.data],
  );
  // 読書中は開けない宛先を隠す。詳細画面では作者が書いたとおりに表示する。
  const contentReady = !contentQuery.isPlaceholderData && contentQuery.data?.page === sourcePage - 1;
  const currentContent = contentReady ? contentQuery.data : null;
  const cleanHtml = useMemo(() => prepareDocumentHtml(currentContent?.html ?? "", source.assetUrl, { linkifyBareUrls: true, pageJumps: true }), [currentContent?.html, source]);
  // 探した語には本文の中で印を入れる。ページ番号を返すだけだったころは、
  // 押しても本文の頭へ動くだけで、どこに在ったのかは自分で探し直しだった。
  const marked = useMemo(() => highlightMatches(cleanHtml, markedTerm), [cleanHtml, markedTerm]);
  const preparedHtml = marked.html;
  const hitCount = marked.count;
  // 途中のページを読めなかったときも、ページの数は覚えておき、前後のページへ移れるようにする。
  const pageCountRef = useRef({ key: "", count: 1 });
  const pageCountKey = `${id}.${version ?? ""}`;
  if (contentQuery.data) pageCountRef.current = { key: pageCountKey, count: contentQuery.data.pageCount };
  const pageCount = contentQuery.data?.pageCount ?? (pageCountRef.current.key === pageCountKey ? pageCountRef.current.count : 1);
  const hasSourcePages = pageCount > 1;
  // 取得元から本文を受け取れなかった作品。白い紙だけを出さず、読んだことにもしない。
  const blank = contentReady && pageCount === 1 && !contentQuery.data?.html.trim();
  const vertical = settings.writing === "vertical";
  const docked = panel !== null && roomy && !vertical;
  const holdPlace = () => {
    const viewport = scrollRef.current;
    const article = articleRef.current;
    if (viewport && article && !vertical && heldPlaceRef.current === null) heldPlaceRef.current = keepPlace(viewport, article);
  };
  const togglePanel = (next: Panel | null) => {
    if ((next === null) !== (panel === null)) holdPlace();
    setPanel((value) => value === next ? null : next);
  };
  const openPanelRef = useRef<(next: Panel) => void>(() => undefined);
  openPanelRef.current = (next) => { if (panel !== next) togglePanel(next); };
  /** 本文に重ねているときだけ、選んだら面を閉じて行き先を見せる。 */
  const closeOverlay = () => { if (!docked) togglePanel(null); };
  const changeSettings = (next: ReaderSettings) => {
    holdPlace();
    setSettings(next);
  };
  useLayoutEffect(() => {
    const restore = heldPlaceRef.current;
    heldPlaceRef.current = null;
    const viewport = scrollRef.current;
    if (!restore || !viewport) return;
    restore();
    // 利用者が動かしたのではないので、位置を戻した直後の扱いを変えない。
    const restored = restoredPositionRef.current;
    if (restored && restored.offset !== null) restored.offset = flowOffset(viewport, vertical);
  }, [docked, settings, vertical]);
  const positionKey = `piep.reader-position.${readingId ?? "pending"}.${version ?? "current"}`;
  // 残り時間の目安に使う全体の字数。編集版なら編集版の字数になる。
  const totalChars = contentQuery.data?.totalPlainTextChars || metadataQuery.data?.head.textLength || 0;
  /** 扉に出す字数。前の版を開いているときは、その版の字数。 */
  const shownLength = version === null ? metadataQuery.data?.head.textLength ?? totalChars : totalChars;

  useEffect(() => { setVersion(normalizedRequestedVersion); }, [normalizedRequestedVersion]);
  useEffect(() => {
    setSourcePage(1);
  }, [id, version]);
  // 手を鍵盤から離さずに読めるようにする。以前は Ctrl+F だけで、ページを
  // めくるには毎回下の小さな数字を狙って押す必要があった。
  const goToPageRef = useRef<(page: number) => void>(() => undefined);
  const sourcePageRef = useRef(sourcePage);
  sourcePageRef.current = sourcePage;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        openPanelRef.current("find");
        return;
      }
      // 入力中の Escape は、その欄と窓のためのもの。印まで消してしまうと、
      // 検索語を打ち直そうとしただけで見つけた場所を見失う。
      if (event.key === "Escape" && !isTyping(event.target)) {
        setMarkedTerm("");
        return;
      }
      if (isTyping(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
      // 開いている窓の中で押した鍵は、その窓のもの。後ろの本文をめくらない。
      if ((event.target as HTMLElement | null)?.closest?.("[role='dialog'], [role='menu'], .mantine-Modal-content")) return;
      const viewport = scrollRef.current;
      const turn = (delta: 1 | -1) => {
        event.preventDefault();
        goToPageRef.current(sourcePageRef.current + delta);
      };
      /**
       * まず 1 画面ぶん読み進め、そのページの端に着いていたときだけ次へ送る。
       *
       * 以前は押した瞬間に転送ページ（128KB ＝ 数万字）が変わっていたので、
       * **読んでいない十数画面を跳び越していた**。本を読む道具として、
       * PageDown が「次の画面」でないのは通らない。
       */
      const advance = (direction: 1 | -1) => {
        event.preventDefault();
        if (!viewport) return;
        if (!atFlowEdge(viewport, vertical, direction)) {
          scrollByScreen(viewport, vertical, direction);
          return;
        }
        const next = sourcePageRef.current + direction;
        if (next < 1 || next > pageCount) return;
        goToPageRef.current(next);
      };
      // 縦書きは右から左へ進む。矢印の向きも本の向きに合わせる。
      const forward = vertical ? "ArrowLeft" : "ArrowRight";
      const backward = vertical ? "ArrowRight" : "ArrowLeft";
      // ボタンやリンクに焦点があるときの Space は、その部品を押す合図。
      // 本文送りに使ってしまうと、鍵盤だけで操作している人が押せなくなる。
      const onControl = (event.target as HTMLElement | null)?.closest?.("button, a[href], [role='button']");
      // 矢印は転送ページの送り。Space / PageDown は読み進み。
      if (event.key === forward) return turn(1);
      if (event.key === backward) return turn(-1);
      if (event.key === "PageDown" || (event.key === " " && !event.shiftKey && !onControl)) return advance(1);
      if (event.key === "PageUp" || (event.key === " " && event.shiftKey && !onControl)) return advance(-1);
      // 上下は一行ぶんの送り。縦書きでも「読み進む向き」へ動かす ―― 縦書きの
      // 本文は窓の高さに収まっていて、上下に動かす余地がそもそも無い。
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (!viewport) return;
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 80 : -80;
        viewport.scrollBy({ top: vertical ? 0 : step, left: vertical ? -step : 0, behavior: "auto" });
        return;
      }
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        const page = event.key === "Home" ? 1 : pageCount;
        if (sourcePageRef.current !== page) return goToPageRef.current(page);
        // もうそのページにいれば、ページの端まで送る。
        if (viewport) scrollToFlowOffset(viewport, vertical, event.key === "Home" ? 0 : readingLength(viewport, vertical));
        return;
      }
      if (event.key === "t") { event.preventDefault(); return openPanelRef.current("outline"); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pageCount, vertical]);
  // 隣のページを先に取っておく。前後 1 ページだけ残して、あとは捨てる。
  //
  // 以前は現在ページ以外を**すべて**捨てていたので、前のページへ戻るたびに
  // IPC を往復して待たされた。本を読むのに、めくるたび待つ道理はない。
  useEffect(() => {
    if (contentQuery.data?.page !== sourcePage - 1) return;
    const neighbours = [sourcePage - 2, sourcePage].filter((page) => page >= 0 && page < pageCount);
    for (const page of neighbours) {
      void queryClient.prefetchQuery({
        queryKey: ["reader-content-page", id, version, page],
        queryFn: () => source.page(version, page),
        staleTime: 60_000,
      });
    }
    const keep = new Set([sourcePage - 2, sourcePage - 1, sourcePage]);
    queryClient.removeQueries({
      queryKey: ["reader-content-page", id, version],
      type: "inactive",
      predicate: (query) => !keep.has(query.queryKey[3] as number),
    });
  }, [contentQuery.data?.page, id, pageCount, queryClient, source, sourcePage, version]);

  useEffect(() => {
    const update = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", update);
    update();
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);
  useEffect(() => { setJumpPage(sourcePage); }, [sourcePage]);
  // 全画面で読み進めている間は、上下の帯を隠す。少し戻すか、帯のある所へ指すと出る。
  // 帯の分の余白は空けたままなので、出しても隠しても本文は動かない。
  useEffect(() => {
    const viewport = scrollRef.current;
    const root = viewport?.closest<HTMLElement>(".reader-page");
    if (!fullscreen || !viewport || !root || !contentReady) return;
    let last = flowOffset(viewport, vertical);
    const quiet = (value: boolean) => root.toggleAttribute("data-quiet", value);
    const onScroll = () => {
      const offset = flowOffset(viewport, vertical);
      if (Math.abs(offset - last) < 8) return;
      quiet(offset > last && !atReadingEnd(viewport, vertical));
      last = offset;
    };
    const onPointer = (event: PointerEvent) => { if (event.clientY < 64 || event.clientY > window.innerHeight - 64) quiet(false); };
    const onFocus = (event: FocusEvent) => { if (event.target !== viewport) quiet(false); };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pointermove", onPointer, { passive: true });
    root.addEventListener("focusin", onFocus);
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      window.removeEventListener("pointermove", onPointer);
      root.removeEventListener("focusin", onFocus);
      quiet(false);
    };
  }, [contentReady, fullscreen, vertical]);

  // 届いたページの先頭から読み始める。縦書きは右端が先頭なので、寸法が
  // 決まってから寄せる。
  useEffect(() => {
    if (!pendingPageStartRef.current || !contentReady) return;
    pendingPageStartRef.current = false;
    const viewport = scrollRef.current;
    if (viewport) scrollToStart(viewport, vertical, false);
  }, [contentReady, sourcePage, vertical]);

  // 縦書きでは、あとから届いた挿絵の幅だけ先の方へずれる。
  useEffect(() => {
    const viewport = scrollRef.current;
    const article = articleRef.current;
    if (!vertical || !contentReady || !viewport || !article) return;
    return steadyVerticalImages(viewport, article, () => {
      const restored = restoredPositionRef.current;
      if (restored && restored.offset !== null) restored.offset = flowOffset(viewport, vertical);
    });
  }, [contentReady, preparedHtml, vertical]);

  // 縦書きに切り替えた直後も、また本の先頭が右端になる。読んでいた行へ
  // 戻し直す。
  useEffect(() => {
    restoredPositionRef.current = null;
  }, [vertical]);

  // 開いた行を、あとから届く挿絵に押されても保つ。ページ・版・組み方が替わったら手放す。
  useEffect(() => () => {
    releaseLineRef.current?.();
    releaseLineRef.current = null;
  }, [positionKey, sourcePage, vertical]);

  const holdLineHere = (line: LinePlace, placed: () => void): boolean => {
    const viewport = scrollRef.current;
    const article = articleRef.current;
    if (!viewport || !article) return false;
    releaseLineRef.current?.();
    releaseLineRef.current = holdLine(viewport, article, line, placed);
    return releaseLineRef.current !== null;
  };
  /** 目印の行へ送る。横書きでは、あとから届く挿絵で動いても保つ。 */
  const goToAnchor = (viewport: HTMLElement, article: HTMLElement, anchor: number): boolean => vertical
    ? scrollToAnchor(viewport, article, anchor)
    : holdLineHere({ index: anchor, ratio: 0, past: 0 }, () => undefined);
  const placeLineRef = useRef({ holdLineHere, goToAnchor });
  placeLineRef.current = { holdLineHere, goToAnchor };

  // 探した語のところへ送る。縦書きでも効くように、向きの取り決めに依らない
  // `scrollIntoView` を使う。
  useEffect(() => {
    const article = articleRef.current;
    if (!article || !contentReady) return;
    article.querySelectorAll(".reader-hit--current").forEach((node) => node.classList.remove("reader-hit--current"));
    if (!markedTerm || hitCount === 0) return;
    const pending = pendingHitRef.current;
    const wanted = pending === null ? hitIndex : pending === -1 ? hitCount - 1 : pending;
    pendingHitRef.current = null;
    const index = Math.min(Math.max(0, wanted), hitCount - 1);
    if (index !== hitIndex) { setHitIndex(index); return; }
    const target = article.querySelector<HTMLElement>(`[${HIT_ATTRIBUTE}="${index}"]`);
    if (!target) return;
    target.classList.add("reader-hit--current");
    const viewport = scrollRef.current;
    if (viewport) return holdInView(viewport, article, target);
  }, [contentReady, hitCount, hitIndex, hitRequest, markedTerm, preparedHtml, vertical]);

  /**
   * 目次で選んだ見出しへ寄せる。
   *
   * ページ番号しか見ていなかったころは、同じページに載っている見出しが
   * すべて同じ場所 ―― ページの先頭 ―― へ着いた。転送ページは 128KB あるので、
   * 20 個の章が並ぶページでは目次が目次として働いていなかった。
   */
  useEffect(() => {
    const index = pendingOutlineRef.current;
    const article = articleRef.current;
    if (index === null || !article || !contentReady) return;
    pendingOutlineRef.current = null;
    const heading = article.querySelectorAll<HTMLElement>("h2")[index];
    if (heading) scrollElementIntoView(heading, { block: "start", inline: "start", behavior: "auto" });
  }, [contentReady, preparedHtml, sourcePage]);

  // 復元より保存を先に実行すると、復元前の scrollTop 0 で保存位置を上書きする。
  // effect は宣言順に動くため、復元を先に置く。
  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || readingId === null || !contentQuery.data) return;
    if (restoredPositionRef.current?.key === positionKey) return;
    if (shelfReadingPending) return;
    const stored = readReadingPosition(readingId, version);
    const newer = (at: number | null) => at !== null && stored?.at !== undefined && at > stored.at;
    // ほかの端末で読み終えた・読書中から外した作品は、手元に途中の位置が残っていても頭から開く。
    const closedElsewhere = remoteReading
      ? remoteReading.finished && !remoteReading.mine && newer(remoteReading.updatedAt)
      : newer(shelfClearedAt);
    const local = closedElsewhere ? null : stored;
    // 端末内に細かな位置がなければ、棚の読書中から開く。端末内にも位置があれば、
    // ほかの端末でさらに読み進めたときだけ棚を優先する。
    const shelfPosition = remoteReading && !remoteReading.finished
      && (!local || (!remoteReading.mine && local.at !== undefined && remoteReading.updatedAt > local.at))
      ? remoteReading
      : null;
    const saved = shelfPosition ? { page: shelfPosition.page, top: 0, mode: undefined, anchor: undefined, line: undefined } : local;
    const savedRatio = shelfPosition?.ratio ?? null;
    const savedPage = Math.min(Math.max(1, saved?.page ?? 1), Math.max(1, pageCount));
    const savedTop = Math.max(0, saved?.top ?? 0);
    if (sourcePage !== savedPage) {
      setSourcePage(savedPage);
      return;
    }
    // `placeholderData` は移動前のページなので、目的のページが届くまで復元しない。
    if (!contentReady || contentQuery.data.page !== savedPage - 1) return;
    // 最初のフレームでは本文の高さが足りず、保存位置を指定しても 0 に丸められる。
    // 位置が定着するまでやり直し、途中で取り消された場合も次に再試行できるようにする。
    let cancelled = false;
    let frame = 0;
    // 縦書きで、桁の組み上がりを待つための控え。
    let lastLength = -1;
    const deadline = performance.now() + 2000;
    // 組み方を変えたあとの px は当てにしない。縦書きの「読み進んだ量」は
    // 横書きのそれと別の軸で測ったもので、そのまま使うと見当違いの場所へ着く。
    const sameMode = (saved?.mode ?? "horizontal") === (vertical ? "vertical" : "horizontal");
    const markRestored = () => {
      restoredPositionRef.current = { key: positionKey, offset: flowOffset(viewport, vertical) };
    };
    const attempt = () => {
      if (cancelled) return;
      // ほかの端末の位置は、画面の上端にあった行。画面の大きさが違っても同じ行から続けられる。
      // 行が無い位置だけ、ページの中の割合で戻す。
      if (savedRatio !== null) {
        const article = articleRef.current;
        const place = shelfPosition?.line ? sharedPlace(shelfPosition.line) : null;
        if (article?.querySelector(".reader-hit--current")) {
          markRestored();
          return;
        }
        if (place && !vertical && placeLineRef.current.holdLineHere(place, markRestored)) return;
        const length = readingLength(viewport, vertical);
        const shift = place && vertical && article ? lineShift(viewport, article, place, true) : null;
        if (shift !== null) {
          scrollToFlowOffset(viewport, true, flowOffset(viewport, true) + shift);
          if ((length === lastLength && Math.abs(shift) < 2) || performance.now() >= deadline) {
            markRestored();
            return;
          }
          lastLength = length;
          frame = requestAnimationFrame(attempt);
          return;
        }
        scrollToFlowOffset(viewport, vertical, savedRatio * length);
        const settled = length === lastLength && Math.abs(flowOffset(viewport, vertical) - savedRatio * Math.max(0, length)) < 2;
        if (settled || performance.now() >= deadline) {
          markRestored();
          return;
        }
        lastLength = length;
        frame = requestAnimationFrame(attempt);
        return;
      }
      // 行の目印があればそれで戻す。文字の大きさを変えていても同じ行へ着く。
      // px しか憶えていなかったころは、読書設定を触った瞬間に迷子になった。
      const line = vertical ? undefined : saved?.line ?? (saved?.anchor === undefined ? undefined : { index: saved.anchor, ratio: 0, past: 0 });
      const article = articleRef.current;
      // 探した語を見せている間は、そちらが場所を決める。
      if (line && article?.querySelector(".reader-hit--current")) {
        markRestored();
        return;
      }
      if (line && placeLineRef.current.holdLineHere(line, markRestored)) return;
      if (saved?.anchor !== undefined && article && scrollToAnchor(viewport, article, saved.anchor)) {
        markRestored();
        return;
      }
      if (vertical) {
        // 縦書きは右端が本の先頭。桁がまだ組み上がっていない最初のフレームでは
        // 横幅が窓と同じで、「先頭」も 0 になってしまう。**幅が二フレーム続けて
        // 変わらなくなるまで**待つ ―― 一度で諦めていたころは、縦書きで開くと
        // 本の最後のページが出ていた。
        const length = readingLength(viewport, true);
        if (sameMode && savedTop > 0) scrollToFlowOffset(viewport, true, savedTop);
        else scrollToStart(viewport, true, false);
        const settled = length === lastLength
          && Math.abs(flowOffset(viewport, true) - (sameMode ? Math.min(savedTop, length) : 0)) < 2;
        if (settled || performance.now() >= deadline) {
          markRestored();
          return;
        }
        lastLength = length;
        frame = requestAnimationFrame(attempt);
        return;
      }
      viewport.scrollTop = sameMode ? savedTop : 0;
      if (Math.abs(viewport.scrollTop - (sameMode ? savedTop : 0)) < 2 || performance.now() >= deadline) {
        markRestored();
        return;
      }
      frame = requestAnimationFrame(attempt);
    };
    // 最初の一回はその場で。窓が隠れている間は requestAnimationFrame が
    // 動かないので、フレーム待ちだけに任せると位置がいつまでも戻らない。
    attempt();
    return () => { cancelled = true; cancelAnimationFrame(frame); };
  }, [contentReady, contentQuery.data, pageCount, positionKey, readingId, remoteReading, shelfClearedAt, shelfReadingPending, sourcePage, version, vertical]);
  useEffect(() => {
    const pending = pendingBookmarkRef.current;
    const viewport = scrollRef.current;
    if (!pending || !viewport || !contentReady || contentQuery.data?.page !== pending.page - 1) return;
    let cancelled = false;
    let frame = 0;
    const deadline = performance.now() + 2_000;
    const apply = () => {
      if (cancelled) return;
      const article = articleRef.current;
      if (pending.anchor !== undefined && article && placeLineRef.current.goToAnchor(viewport, article, pending.anchor)) {
        pendingBookmarkRef.current = null;
        return;
      }
      scrollToFlowOffset(viewport, vertical, pending.top);
      if (Math.abs(flowOffset(viewport, vertical) - pending.top) < 2 || performance.now() >= deadline) {
        pendingBookmarkRef.current = null;
        return;
      }
      frame = requestAnimationFrame(apply);
    };
    frame = requestAnimationFrame(apply);
    return () => { cancelled = true; cancelAnimationFrame(frame); };
  }, [contentQuery.data?.page, contentReady, sourcePage, vertical]);
  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || !contentReady || blank || readingId === null) return;
    // 読んでいる位置の保存は、スクロールのたびに `getItem` + `parse` +
    // `stringify` + `setItem` を同期で走らせていた。指を滑らせている間は
    // 1秒に数十回になり、長い本ではその分だけ引っかかる。**進み具合の表示は
    // 毎回更新し、書き込みだけを間引く。** 離れるときに必ず書き切るので、
    // 最後に読んでいた場所は失われない。
    let pendingTop: number | null = null;
    let pendingPersist = false;
    // 棚へは間引いて書く（書くたびに棚の記録が一つ増える）。ページを移ったとき・読み終えたとき・
    // 離れるときは必ず書く。割合は最後に本当にスクロールしたときに測ったもの。
    let shelfAt = 0;
    let shelfPage = 0;
    let shelfDirty = false;
    let lastRatio = 0;
    let lastLine: SharedLine | null = null;
    let shelfWriteSequence = 0;
    const finished = () => readingFinished(sourcePage - 1, pageCount, atReadingEnd(viewport, vertical));
    // 読み切ったかは、この本文が画面にある間に測る。片付けのときは次のページに替わったか画面から
    // 外れていて、高さの無い本文を「末尾にいる」と測ってしまう。
    const article = articleRef.current;
    let ended = false;
    const toShelf = (finished: boolean, force: boolean) => {
      if (!shelfReading) return;
      if (finished && shelfWrite.finished) {
        shelfDirty = false;
        return;
      }
      const now = Date.now();
      if (!force && !finished && sourcePage === shelfPage && now - shelfAt < SHELF_READING_INTERVAL) {
        shelfDirty = true;
        return;
      }
      shelfAt = now;
      shelfPage = sourcePage;
      shelfDirty = false;
      shelfWrite.inProgress = !finished;
      shelfWrite.finished = finished;
      const sequence = ++shelfWriteSequence;
      const ratio = finished ? 1 : lastRatio;
      const line = finished ? null : lastLine;
      queueShelf(async (expected) => {
        try {
          return await shelfReading.write(version, sourcePage, ratio, line, finished, expected);
        } catch (error) {
          // 最後の読了の書き込みが失敗したら、次に動いたときへ再試行を残す。
          if (finished && sequence === shelfWriteSequence) shelfWrite.finished = false;
          throw error;
        }
      });
    };
    // 棚へ書くのと消すのは、出した順に届ける。間引いた書き込みが、あとの消去を追い越さない。
    const queueShelf = (operation: (expected: string) => Promise<string>) => {
      shelfQueueRef.current = shelfQueueRef.current.then(async () => {
        if (typeof shelfWrite.generation !== "string") return;
        try {
          shelfWrite.generation = await operation(shelfWrite.generation);
          // 読書中・読了が変わったときだけ、一覧とホームのカードを取り直させる。
          const mark = shelfWrite.inProgress ? "reading" : shelfWrite.finished ? "finished" : null;
          if (mark !== shelfWrite.listed) {
            shelfWrite.listed = mark;
            void invalidateWorkFlagViews(queryClient, id);
          }
        } catch {
          // 途中でほかの端末が書いた位置を、あとから並んだ要求で上書きしない。
          shelfWrite.generation = null;
          notifications.show({
            color: "red",
            title: "読書位置をライブラリに保存できません",
            message: "ライブラリの位置を確認するには、読む画面を開き直してください。",
          });
        }
      });
    };
    let saveTimer: number | null = null;
    let progressFrame: number | null = null;
    const flush = () => {
      saveTimer = null;
      if (article?.isConnected) ended = finished();
      // 背景の窓では描画が間引かれてもタイマーは動く。描画前の最後のスクロールを失わない。
      if (pendingTop === null && pendingPersist && restoredPositionRef.current?.key === positionKey) {
        pendingTop = flowOffset(viewport, vertical);
      }
      if (pendingTop === null) return;
      // 行の目印は書き込むときにだけ数える。スクロールのたびに数えていては、
      // 行の多い本で指を滑らせている間じゅう本文を走査することになる。
      // 最後のページを読み切ったら、読書中の棚から降ろす。降ろす口が
      // 「作品を消したとき」しか無かったので、読み終えた本も棚に積まれ続けていた。
      if (ended) {
        clearReadingPosition(readingId, version);
        toShelf(true, true);
        pendingTop = null;
        pendingPersist = false;
        return;
      }
      // 読書中かどうかは、閉じる直前にどこを開いていたかで決める。本の先頭に戻っていれば
      // 位置を書かず、それまでに書いた位置も消す。開いただけ・少し動かして戻しただけで
      // 読書中の棚に載っていた。読み終えた作品は、開き直して先頭で閉じても読了のまま残す。
      if (sourcePage === 1 && pendingTop <= 1) {
        clearReadingPosition(readingId, version);
        // 棚に読書中の位置が無ければ、消しに行かない。読み終えた作品を読み返して先頭に
        // 戻ったら、読書中でなく読了に戻す。
        if (shelfReading && shelfWrite.inProgress) {
          shelfWrite.inProgress = false;
          shelfWrite.finished = shelfWrite.openedFinished;
          queueShelf(shelfWrite.openedFinished
            ? (expected) => shelfReading.write(version, pageCount, 1, null, true, expected)
            : (expected) => shelfReading.write(version, null, 0, null, false, expected));
        }
        shelfDirty = false;
        pendingTop = null;
        pendingPersist = false;
        return;
      }
      const anchor = article?.isConnected ? currentAnchor(viewport, article, vertical) : null;
      writeReadingPosition(readingId, version, {
        page: sourcePage,
        top: pendingTop,
        mode: vertical ? "vertical" : "horizontal",
        ...(anchor === null ? {} : { anchor }),
        ...(article?.isConnected && !vertical ? { line: linePlace(viewport, article) } : {}),
      });
      toShelf(false, false);
      pendingTop = null;
      pendingPersist = false;
    };
    const paintProgress = (persist: boolean) => {
      progressFrame = null;
      // 縦書きは横に流れる。始まりがどちら端かは端末の取り決め次第なので、
      // 「どれだけ動いたか」の絶対値で測る。
      const total = readingLength(viewport, vertical);
      const offset = flowOffset(viewport, vertical);
      const pageProgress = total <= 0 ? 100 : Math.max(0, Math.min(100, offset / total * 100));
      const progress = hasSourcePages
        ? ((sourcePage - 1) + pageProgress / 100) / pageCount * 100
        : pageProgress;
      const indicator = progressRef.current;
      if (indicator) {
        indicator.style.setProperty("--reader-progress-ratio", String(progress / 100));
        indicator.setAttribute("aria-valuenow", String(Math.round(progress)));
      }
      // 帯だけでは「あとどれくらいか」が読めない。数と残り時間の目安を添える。
      // 描き直しを起こさないよう、文字は直接書き換える。
      const label = progressTextRef.current;
      if (label) {
        const remaining = Math.max(0, totalChars * (1 - progress / 100));
        label.textContent = finished() ? "読了" : `${readingPercent(progress / 100)}%・残り${formatReadingTime(remaining)}`;
      }
      toTopRef.current?.toggleAttribute("data-visible", progress > 8);
      // 最初の呼び出しは保存位置の復元前なので、そこで書くと毎回 0 で上書きしてしまう。
      // 利用者が実際にスクロールした位置だけを保存する。
      ended = finished();
      if (!persist || restoredPositionRef.current?.key !== positionKey) return;
      // 縦書きの `scrollTop` は常に 0 なので、そのまま憶えると「先頭」しか
      // 記録されない。読み始めからの距離で憶える。
      pendingTop = offset;
      lastRatio = total <= 0 ? 0 : Math.max(0, Math.min(1, offset / total));
      if (article?.isConnected) lastLine = sharedLine(viewport, article, vertical);
      pendingPersist = false;
    };
    const update = (event?: Event) => {
      const restored = restoredPositionRef.current;
      // 位置を戻したときの scroll 通知は、復元が済んでから届くことがある。
      // 実際にそこから動くまでは、進み具合の表示だけを更新する。
      if (event && restored?.key === positionKey && restored.offset !== flowOffset(viewport, vertical)) {
        restored.offset = null;
        pendingPersist = true;
        if (saveTimer === null) saveTimer = window.setTimeout(flush, 400);
      }
      // トラックパッドは一度の描画前に複数のスクロールを発生させる。
      // 表示用の進捗は React 全体を毎回更新せず、フレームごとに直接描く。
      if (!event) {
        paintProgress(false);
      } else if (progressFrame === null) {
        progressFrame = window.requestAnimationFrame(() => paintProgress(pendingPersist));
      }
    };
    viewport.addEventListener("scroll", update, { passive: true });
    update();
    if (turnedPageRef.current && restoredPositionRef.current?.key === positionKey) {
      turnedPageRef.current = false;
      pendingPersist = true;
      saveTimer = window.setTimeout(flush, 400);
    }
    // 読む画面のまま閉じると、下の片付けは走らない。間引いた分を棚へ届けてから閉じる。
    const unregister = registerClosingWrite(async () => {
      flush();
      if (shelfDirty) toShelf(false, true);
      await shelfQueueRef.current;
    });
    return () => {
      unregister();
      viewport.removeEventListener("scroll", update);
      if (progressFrame !== null) {
        window.cancelAnimationFrame(progressFrame);
        if (pendingPersist && restoredPositionRef.current?.key === positionKey) {
          pendingTop = flowOffset(viewport, vertical);
        }
      }
      if (saveTimer !== null) window.clearTimeout(saveTimer);
      flush();
      if (shelfDirty) toShelf(false, true);
    };
  }, [blank, contentReady, hasSourcePages, id, positionKey, queryClient, readingId, shelfReading, shelfWrite, sourcePage, pageCount, totalChars, version, vertical]);
  // 手元にある作品・作者を指すリンクに印を付ける。押す前に、それがこの道具の
  // 中の場所だと分かる。
  useLibraryLinkMarks(articleRef, preparedHtml);

  if (metadataQuery.isLoading || (contentQuery.isLoading && pageCount <= 1)) return <div className="page"><LoadingState label="リーダーを準備しています" /></div>;
  const pageFailed = Boolean(contentQuery.error) && !contentQuery.data && pageCount > 1;
  if (metadataQuery.error || !metadataQuery.data || (!contentQuery.data && !pageFailed && !(contentQuery.isFetching && pageCount > 1))) return <div className="page"><ErrorState error={metadataQuery.error ?? contentQuery.error ?? "作品が見つかりません"} retry={() => { metadataQuery.refetch(); contentQuery.refetch(); }} /></div>;
  const work = metadataQuery.data.head;
  const currentVersion = version ?? work.currentVersion;
  // 反映中の編集が、いま手元にある版より古い本文の上に載っているか。
  const staleEditBase = work.staleEditBase;
  const openSource = async () => {
    const url = sourceUrl(work.source, work.sourceId, work.contentType, work.authorKey);
    if (!url) return;
    await openExternalUrl(url);
  };
  /** pixiv の原稿ページ番号を、実際に運ばれてくるページ番号へ直す。
   *
   *  長い原稿ページは転送のために割られる。対応表を見ずに番号をそのまま
   *  使っていたので、割られた作品では `[jump:5]` が 5 ページ目ではない
   *  どこかへ飛んでいた。 */
  const transportPageForSourcePage = (page: number) => {
    const starts = contentQuery.data?.sourcePageStarts ?? [];
    const start = starts[Math.max(0, page - 1)];
    return start === undefined ? page : start + 1;
  };
  const handleArticleClick = async (event: React.MouseEvent<HTMLElement>) => {
    // 取り込んだ本文の頭に置いた「原本を見る」。取り込みを疑いたいときと、
    // 図版が紙面にしか無いときのための道。
    const original = (event.target as HTMLElement).closest<HTMLElement>("button.attachment-original");
    const originalPath = original?.dataset.localPath;
    if (originalPath) {
      event.preventDefault();
      setPdfOriginal({ workId: String(id), localPath: originalPath, fileName: original?.dataset.fileName || "添付ファイル" });
      return;
    }
    const image = (event.target as HTMLElement).closest<HTMLImageElement>("img.novel-image, .reader-content img");
    if (image?.currentSrc || image?.src) {
      // 挿絵は押しても何も起こらなかった。小さいまま眺めるしかない絵を
      // 本文に置いておく理由はない。
      event.preventDefault();
      setZoomImage({ src: image.currentSrc || image.src, alt: image.alt || "本文画像" });
      return;
    }
    const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
    if (!anchor) return;
    const jumpPage = Number(anchor.dataset.page);
    if (anchor.classList.contains("jump-link") && Number.isFinite(jumpPage)) {
      event.preventDefault();
      goToSourcePage(transportPageForSourcePage(jumpPage));
      return;
    }
    // シリーズ・前編・別の作者ページなどは、まず棚に保存されているかを確かめる。
    await openContentLink(event);
  };
  const goToSourcePage = (page: number) => {
    const next = Math.min(Math.max(1, page), pageCount);
    if (next === sourcePage) return;
    // 送り先が決まっていないときだけ、新しいページの先頭から読み始める。
    // ここで直に動かしていたころは、まだ届いていないページの寸法に対して
    // 動かしていたので、縦書きでは着く場所が定まらなかった。
    if (pendingBookmarkRef.current === null && pendingHitRef.current === null && pendingOutlineRef.current === null) pendingPageStartRef.current = true;
    turnedPageRef.current = true;
    setSourcePage(next);
  };
  /** 目次の項目へ。同じページなら、その場でその見出しまで寄せる。 */
  const goToOutline = (entry: { page: number; index: number }) => {
    if (entry.page === sourcePage && contentReady) {
      const heading = articleRef.current?.querySelectorAll<HTMLElement>("h2")[entry.index];
      if (heading) scrollElementIntoView(heading, { block: "start", inline: "start", behavior: "auto" });
      return;
    }
    pendingOutlineRef.current = entry.index;
    goToSourcePage(entry.page);
  };
  goToPageRef.current = goToSourcePage;
  const addBookmarkHere = () => {
    if (!contentReady) return;
    const viewport = scrollRef.current;
    const article = articleRef.current;
    // 読み始めからの距離で測る。`scrollTop` は縦書きでは常に 0 なので、
    // どこに挟んでも「0%」のしおりばかりが並んでいた。
    const top = viewport ? Math.round(flowOffset(viewport, vertical)) : 0;
    // 進捗の状態は次のスクロールまで更新されないため、ここで現在位置を測る。
    const scrollable = viewport ? readingLength(viewport, vertical) : 0;
    const percent = scrollable > 0 ? Math.round(top / scrollable * 100) : 0;
    const label = `${hasSourcePages ? `${sourcePage}ページ・` : ""}${percent}%`;
    const anchor = viewport && article ? currentAnchor(viewport, article, vertical) : null;
    // 番号と割合だけでは、どのしおりがどれだか分からない。挟んだところの
    // 書き出しを一緒に憶えておく。
    const excerpt = excerptAt(viewport, article, vertical);
    addBookmark({ page: sourcePage, top, label, ...(anchor === null ? {} : { anchor }), ...(excerpt ? { excerpt } : {}) });
    notifications.show({ color: "piep", message: `しおりを挟みました（${label}）` });
  };
  const jumpToBookmark = (bookmark: Bookmark) => {
    const page = Math.min(Math.max(1, bookmark.page), Math.max(1, pageCount));
    if (page === sourcePage && contentReady) {
      const viewport = scrollRef.current;
      const article = articleRef.current;
      if (bookmark.anchor !== undefined && viewport && article && goToAnchor(viewport, article, bookmark.anchor)) return;
      if (viewport) scrollToFlowOffset(viewport, vertical, bookmark.top);
      return;
    }
    // 一度の描画待ちではページ取得が終わらない。目的のページが届くまで移動先を保つ。
    pendingBookmarkRef.current = { page, top: bookmark.top, anchor: bookmark.anchor };
    turnedPageRef.current = true;
    setSourcePage(page);
  };
  /** 検索結果や目次から、そのページの目当ての場所へ送る。 */
  const goToHit = (page: number, index: number) => {
    setMarkedTerm(readerSearch.trim());
    setHitIndex(index);
    setHitRequest((value) => value + 1);
    if (page === sourcePage) return;
    pendingHitRef.current = index;
    goToSourcePage(page);
  };
  /** その向きに、まだ一致の残っているページがあるか。 */
  const nextHitPage = (delta: number): number | undefined => delta > 0
    ? markedPages.find((page) => page > sourcePage)
    : [...markedPages].reverse().find((page) => page < sourcePage);
  const canStepHit = (delta: number) => {
    const next = hitIndex + delta;
    if (hitCount > 0 && next >= 0 && next < hitCount) return true;
    return nextHitPage(delta) !== undefined;
  };
  const stepHit = (delta: number) => {
    const next = hitIndex + delta;
    if (hitCount > 0 && next >= 0 && next < hitCount) { setHitIndex(next); return; }
    // このページの端まで来たら、次に一致のあるページまで送る。**隣**ではなく
    // 次の当たりまで。隣に一致が無いだけで行き止まりになっていた。
    const target = nextHitPage(delta);
    if (target === undefined) return;
    pendingHitRef.current = delta > 0 ? 0 : -1;
    goToSourcePage(target);
  };

  const openPath = (path: string) => navigate(path);
  const authorPath = work.authorKey ? `/people/${encodeURIComponent(work.source)}/${encodeURIComponent(work.authorKey)}` : null;
  const seriesPath = work.seriesKey ? `/series/${encodeURIComponent(work.source)}/${encodeURIComponent(work.seriesKey)}` : null;
  const choosesVersion = work.isEdited || work.versions.length > 1 || version !== null;
  const tool = (name: Panel, label: string, Icon: LucideIcon, ariaLabel = label) => (
    <Tooltip label={label}><ActionIcon variant="subtle" color={panel === name ? "piep" : "gray"} aria-label={ariaLabel} aria-expanded={panel === name} onClick={() => togglePanel(name)}><Icon size={IconSize.nav} /></ActionIcon></Tooltip>
  );
  const favoriteLabel = work.favorite ? "お気に入りから外す" : "お気に入りに追加";
  const toggleFavorite = async () => {
    try {
      await shelfSetUserState(String(work.id), { favorite: !work.favorite });
      await queryClient.invalidateQueries({ queryKey: source.head.queryKey });
      await invalidateWorkFlagViews(queryClient);
    } catch (error) {
      notifications.show({ color: "red", title: "お気に入りを変更できません", message: errorMessage(error) });
    }
  };
  const steps = markedTerm ? <HitSteps
    label={hitCount ? `${hitIndex + 1} / ${hitCount}` : markedPages.length ? `このページには無し（他${markedPages.length}ページ）` : "一致なし"}
    canPrevious={canStepHit(-1)}
    canNext={canStepHit(1)}
    onStep={stepHit}
  /> : null;
  return (
    <div ref={measureRoot} className={`reader-page reader-theme--${settings.theme}${vertical ? " reader-page--vertical" : ""}`} data-docked={docked ? (panel === "next" || panel === "info" ? "wide" : "narrow") : undefined}>
      <header className="reader-toolbar">
        <Group h="100%" px="md" justify="space-between" wrap="nowrap">
          <Group wrap="nowrap" miw={0} gap="sm">
            <Tooltip label="作品の詳細へ戻る"><ActionIcon variant="subtle" color="gray" aria-label="作品の詳細へ戻る" onClick={() => returnTo(`/works/${work.id}`)}><Icons.back size={IconSize.nav} /></ActionIcon></Tooltip>
            {/* タイトルだけにする。取得元と作者は文書の先頭にあり、ここで繰り返すとバーが混むだけ。 */}
            <ClippedTooltip label={work.title}><Text size="sm" fw={700} className="line-clamp-1 reader-toolbar__title">{work.title}</Text></ClippedTooltip>
            <Text component="span" ref={progressTextRef} size="xs" c="dimmed" className="reader-progress-text" aria-live="off" />
          </Group>
          <Group gap={6} wrap="nowrap">
            {/* 編集版が古い版の上に載っているときは、そう名乗る。取り込み直した
                本文があるのに、読み手にはそれが見えないままだった。 */}
            {/* 狭い窓でも隠さない。隠していたころは、版の選択のいちばん上の
                「編集版」だけが手がかりだった。取り込んだ版を選んで読んで
                いるあいだは、編集版ではないので名乗らない。 */}
            {work.isEdited && version === null && (staleEditBase === null
              ? <Tooltip label="ローカルで編集し、反映した本文を表示しています。取り込んだ本文は版の選択から読めます。"><Badge color="piep" variant="light">編集版</Badge></Tooltip>
              : <Tooltip label={`この編集版は第${staleEditBase}版の本文をもとにしています。取り込み済みの第${work.currentVersion}版は表示されていません。`}>
                  <Badge color="yellow" variant="light">編集版（第{staleEditBase}版をもとに）</Badge>
                </Tooltip>)}
            {/* 自動保存の下書きは、反映するまでここには出ない。直したのに
                変わらない、と思わせないよう、残っていることだけ告げる。 */}
            {hasDraft && <Tooltip label="編集画面に反映していない下書きがあります。読書画面には反映した本文（無ければ取り込んだ本文）が出ています。"><Badge color="yellow" variant="light">未反映の下書き</Badge></Tooltip>}
            {/* 編集版はそれと名乗る。以前は反映中でも土台の版番号を出していた
                ので、同じ番号を選び直すと黙って取り込んだ本文へ切り替わり、
                何が起きたのか読み手には分からなかった。選ぶ物が無いときは出さない。 */}
            {choosesVersion && <Select
              size="xs"
              value={work.isEdited && version === null ? EDITED_VERSION : String(currentVersion)}
              // 今の版は番号を持たない扱いにする。番号で開くと、しおりも読書位置も別の物になる。
              onChange={(value) => setVersion(!value || value === EDITED_VERSION || (!work.isEdited && Number(value) === work.currentVersion) ? null : Number(value))}
              data={[
                ...(work.isEdited ? [{ value: EDITED_VERSION, label: "編集版" }] : []),
                ...work.versions.map((item) => ({ value: String(item), label: `第${item}版` })),
              ]}
              allowDeselect={false}
              w={work.isEdited ? 108 : 84}
              aria-label="表示する版"
            />}
            {choosesVersion && <span className="reader-toolbar__divider" aria-hidden />}
            {outlineQuery.data && outlineQuery.data.length > 0 && tool("outline", "目次 (T)", Icons.tableOfContents, `目次（${outlineQuery.data.length}章）`)}
            {tool("find", "本文内を検索 (Ctrl+F)", Icons.search, "本文内を検索")}
            <span className="reader-toolbar__divider" aria-hidden />
            <Tooltip label="現在の位置にしおりを挟む">
              <ActionIcon variant="subtle" color="gray" aria-label="現在の位置にしおりを挟む" disabled={!contentReady} onClick={addBookmarkHere}><Icons.saveSearch size={IconSize.nav} /></ActionIcon>
            </Tooltip>
            <Tooltip label="しおり一覧">
              {/* 隣と同じ素のアイコンボタンにし、件数は自分で描く。Mantine の Indicator は数字を切り、
                  図もバーのほかの部分からずれた。 */}
              <ActionIcon className="reader-bookmark" variant="subtle" color={panel === "marks" ? "piep" : "gray"} aria-label={`しおり一覧（${bookmarks.length}件）`} aria-expanded={panel === "marks"} onClick={() => togglePanel("marks")}>
                <Icons.savedSearch size={IconSize.nav} />
                {bookmarks.length > 0 && <span className="reader-bookmark__count">{bookmarks.length}</span>}
              </ActionIcon>
            </Tooltip>
            <span className="reader-toolbar__divider" aria-hidden />
            {source.shelfReading && tool("next", "次に読む作品", Icons.nextReads)}
            {tool("settings", "表示設定", Icons.readerSettings, "リーダーの表示設定")}
            <Tooltip label={fullscreen ? "全画面を終了" : "全画面で読む"}><ActionIcon variant="subtle" color="gray" aria-label={fullscreen ? "全画面を終了" : "全画面表示"} onClick={() => fullscreen ? document.exitFullscreen() : document.documentElement.requestFullscreen()}>{fullscreen ? <Icons.fullscreenExit size={IconSize.nav} /> : <Icons.fullscreenEnter size={IconSize.nav} />}</ActionIcon></Tooltip>
            <span className="reader-toolbar__divider" aria-hidden />
            {source.shelfReading && <Tooltip label={favoriteLabel}><ActionIcon variant="subtle" color={work.favorite ? "red" : "gray"} aria-label={favoriteLabel} aria-pressed={work.favorite} onClick={() => { void toggleFavorite(); }}><Icons.favorite size={IconSize.nav} fill={work.favorite ? "currentColor" : "none"} /></ActionIcon></Tooltip>}
            <Menu position="bottom-end" withinPortal>
              <Menu.Target><Tooltip label="その他"><ActionIcon variant="subtle" color="gray" aria-label="その他"><Icons.more size={IconSize.nav} /></ActionIcon></Tooltip></Menu.Target>
              <Menu.Dropdown>
                {source.shelfReading && <Menu.Item leftSection={<Icons.info size={IconSize.menu} />} onClick={() => openPanelRef.current("info")}>作品情報</Menu.Item>}
                <Menu.Item leftSection={<Icons.edit size={IconSize.menu} />} onClick={() => navigate(`/editor/${work.id}`)}>編集</Menu.Item>
                {work.versions.length > 1 && <Menu.Item leftSection={<Icons.versionHistory size={IconSize.menu} />} onClick={() => navigate(`/works/${work.id}?tab=history`)}>版を比べる</Menu.Item>}
                <Menu.Item leftSection={<Icons.externalLink size={IconSize.menu} />} onClick={() => { void openSource(); }}>元ページをブラウザで開く</Menu.Item>
              </Menu.Dropdown>
            </Menu>
          </Group>
        </Group>
        <div ref={progressRef} className="reader-progress" role="progressbar" aria-label="読書進捗" aria-valuemin={0} aria-valuemax={100}>
          <span className="reader-progress__bar" />
        </div>
      </header>

      {/* 本文の器そのものに焦点を持たせる。焦点が外側の `main` に載っていた
          ころは、矢印も Space も PageDown も本文を1行も動かさなかった ――
          鍵盤だけで読む人には、そもそも読めない画面だった。 */}
      <ScrollArea
        className="reader-scroll"
        viewportRef={scrollRef}
        type="auto"
        scrollbarSize={8}
        viewportProps={{ tabIndex: 0, role: "region", "aria-label": "本文" }}
      >
        <Box className="reader-stage">
          <Box
            className="reader-paper"
            style={{
              "--reader-font-size": `${settings.fontSize}px`,
              "--reader-line-height": settings.lineHeight,
              "--reader-max-width": `${settings.maxWidth}px`,
              [READING_FONT_VARIABLE]: READER_FONTS[settings.font].family,
            }}
          >
            {pageFailed ? <Stack gap="md"><ErrorState error={contentQuery.error} retry={() => contentQuery.refetch()} />{sourcePage > 1 && <Button variant="default" size="xs" mx="auto" onClick={() => goToSourcePage(sourcePage - 1)}>前のページに戻る</Button>}</Stack> : !contentReady ? <LoadingState label="読書位置のページを読み込んでいます" /> : <>
              {sourcePage === 1 && <Box className="reader-title-page">
              {/* 本の扉と同じく、名乗る物を一つの軸にそろえる。元ページは上の「その他」から開く。 */}
              <ProviderMark provider={work.source} />
              {work.seriesTitle && (seriesPath
                ? <Anchor component="button" type="button" c="dimmed" className="reader-title-page__series" onClick={() => openPath(seriesPath)}>{work.seriesTitle}</Anchor>
                : <Text c="dimmed" className="reader-title-page__series">{work.seriesTitle}</Text>)}
              <Title order={1} className="reader-title-page__title" title={work.title}>{splitSeriesTitle(work.title, work.seriesTitle).rest}</Title>
              {authorPath
                ? <Anchor component="button" type="button" className="reader-title-page__author" onClick={() => openPath(authorPath)}>{work.authorName}</Anchor>
                : <Text className="reader-title-page__author">{work.authorName}</Text>}
              <Text size="sm" c="dimmed" className="reader-title-page__meta">{[work.sourceCreatedAt && formatDate(work.sourceCreatedAt), `${formatNumber(shownLength)}字`, shownLength > 0 && formatReadingTime(shownLength)].filter(Boolean).join("・")}</Text>
              </Box>}
              {sourcePage === 1 && <Divider my="xl" />}
              {blank && <EmptyState icon={Icons.textLength} title="この版に本文はありません" description="取得元の公開範囲などにより、保存したときに本文を受け取れませんでした。" action={<Button variant="default" onClick={() => returnTo(`/works/${work.id}`)}>作品の詳細へ戻る</Button>} />}
              <article ref={articleRef} className="reader-content" onClick={handleArticleClick} dangerouslySetInnerHTML={{ __html: preparedHtml }} />
              {/* 本文の終わりに、まだ続きがあることを置く。転送のために割った
                  だけの切れ目なので、何も無いと作品が終わったように見える。 */}
              {sourcePage < pageCount && <Box className="reader-continue">
                <Text size="sm" c="dimmed">{sourcePage} / {pageCount}ページ</Text>
                <Button variant="light" rightSection={<Icons.next size={IconSize.menu} />} onClick={() => goToSourcePage(sourcePage + 1)}>次のページを読む</Button>
              </Box>}
              {sourcePage === pageCount && !blank && <Box className="reader-finish">
                <ReaderFinish
                  workId={source.shelfReading ? String(work.id) : null}
                  title={work.title}
                  seriesTitle={work.seriesTitle}
                  series={work.seriesKey ? { source: work.source, key: work.seriesKey } : null}
                  authorPath={authorPath}
                  seriesPath={seriesPath}
                  onOpen={openPath}
                  onTop={() => scrollRef.current && scrollToStart(scrollRef.current, vertical)}
                  onBack={() => returnTo(`/works/${work.id}`)}
                />
              </Box>}
            </>}
          </Box>
        </Box>
      </ScrollArea>
      <ReaderFooter workId={source.shelfReading ? String(work.id) : null} onOpen={openPath}>
        {hasSourcePages && <Group gap={5} wrap="nowrap" role="group" aria-label="pixiv原稿のページ操作">
          <Pagination total={pageCount} value={sourcePage} onChange={goToSourcePage} siblings={1} boundaries={1} withEdges size="sm" radius="sm" />
          <Popover opened={jumpOpened} onChange={setJumpOpened} position="top" withArrow shadow="md">
            <Popover.Target><Button variant="subtle" color="gray" size="compact-sm" onClick={() => setJumpOpened((value) => !value)} aria-label="ページ番号を指定">{sourcePage} / {pageCount}</Button></Popover.Target>
            <Popover.Dropdown>
              <form onSubmit={(event) => { event.preventDefault(); goToSourcePage(Math.min(pageCount, Number(jumpPage) || 1)); setJumpOpened(false); }}>
                <Stack gap="xs" w={180}>
                  <NumberInput label="移動先のページ" min={1} max={pageCount} value={jumpPage} onChange={setJumpPage} clampBehavior="blur" aria-label="移動先ページ" />
                  <Button size="xs" type="submit">移動</Button>
                </Stack>
              </form>
            </Popover.Dropdown>
          </Popover>
        </Group>}
      </ReaderFooter>
      <Tooltip label="先頭へ戻る"><ActionIcon ref={toTopRef} className="reader-to-top" size="lg" radius="xl" variant="filled" aria-label="本文の先頭へ戻る" onClick={() => scrollRef.current && scrollToStart(scrollRef.current, vertical)}><Icons.up size={IconSize.nav} /></ActionIcon></Tooltip>

      {/* 探した語の間を行き来する帯。ページ番号だけ返して終わりだったころは、
          結果を押しても本文の頭へ動くだけで、どこに在ったのかは自分で
          探し直しだった。ページが 1 つしかない作品では何も起きなかった。 */}
      {markedTerm && panel !== "find" && <Paper className="reader-hit-bar" shadow="lg" withBorder radius="md" p={5} aria-label="本文内検索の移動">
        <Group gap={6} wrap="nowrap">
          <Text size="xs" fw={700} px={4} className="line-clamp-1" maw={160}>{markedTerm}</Text>
          {steps}
          <Divider orientation="vertical" h={20} />
          <Tooltip label="印を消す"><ActionIcon variant="subtle" color="gray" size={30} aria-label="印を消す" onClick={() => setMarkedTerm("")}><Icons.cancel size={IconSize.menu} /></ActionIcon></Tooltip>
        </Group>
      </Paper>}

      <PdfOriginalViewer target={pdfOriginal} onClose={() => setPdfOriginal(null)} />

      <Modal opened={Boolean(zoomImage)} onClose={() => setZoomImage(null)} size="auto" centered withCloseButton={false} padding={0} className="reader-zoom">
        {zoomImage && <img src={zoomImage.src} alt={zoomImage.alt} className="reader-zoom__image" onClick={() => setZoomImage(null)} />}
      </Modal>

      {panel === "outline" && <OutlinePanel entries={outlineQuery.data ?? []} page={sourcePage} paged={hasSourcePages} onOpen={(entry) => { goToOutline(entry); closeOverlay(); }} onClose={() => togglePanel(null)} />}
      {panel === "marks" && <BookmarksPanel bookmarks={bookmarks} addDisabled={!contentReady} onAdd={addBookmarkHere} onOpen={(bookmark) => { jumpToBookmark(bookmark); closeOverlay(); }} onRemove={removeBookmark} onClose={() => togglePanel(null)} />}
      {panel === "find" && <FindPanel
        value={readerSearch}
        onChange={setReaderSearch}
        term={debouncedReaderSearch}
        hits={readerSearchQuery.data}
        loading={readerSearchQuery.isLoading}
        error={readerSearchQuery.error}
        onRetry={() => { void readerSearchQuery.refetch(); }}
        paged={hasSourcePages}
        page={sourcePage}
        onNext={canStepHit(1) ? () => stepHit(1) : undefined}
        onPrevious={canStepHit(-1) ? () => stepHit(-1) : undefined}
        steps={markedTerm && markedTerm === readerSearch.trim() ? steps : null}
        onOpen={(hit) => { goToHit(hit.page, 0); closeOverlay(); }}
        onClose={() => togglePanel(null)}
      />}
      {panel === "settings" && <SettingsPanel settings={settings} onChange={changeSettings} onClose={() => togglePanel(null)} />}
      {panel === "next" && <ReaderPanel title="次に読む作品" wide onClose={() => togglePanel(null)}><div className="reader-next-panel"><ReaderNextUp workId={String(work.id)} authorPath={authorPath} seriesPath={seriesPath} onOpen={openPath} /></div></ReaderPanel>}
      {panel === "info" && <InfoPanel workId={String(work.id)} onOpenWork={() => navigate(`/works/${work.id}`)} onClose={() => togglePanel(null)} />}
    </div>
  );
}
