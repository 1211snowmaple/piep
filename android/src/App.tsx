import { Icons } from "./icons";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isTauri } from "@tauri-apps/api/core";
import "@shared/design/tokens.css";
import "@shared/design/reader.css";
import "@shared/design/work-card.css";
import "@shared/design/entity-card.css";
import { useSystemBars } from "./systemBars";
import "./App.css";
import "./App.desktop.css";
import "./App.reader.css";
import "./App.library.css";
import { PiepLockup } from "./PiepLockup";
import { AppSidebar, type Section, type Shelf } from "./AppSidebar";
import { PcLibrary } from "./PcLibrary";
import { PcConnectionSettings } from "./PcConnectionSettings";
import { NoticeSettings } from "./NoticeSettings";
import { takeOpenedNotice, type NoticeTarget } from "./notices";
import { saveState } from "./saveRequests";
import { refreshAfterSave, useSaveRequests } from "./useSaveRequests";
import { AppUpdateNotice, AppUpdateSettings, useAppUpdate } from "./appUpdate";
import { refreshReading, sendReading } from "./readingSync";
import { OnlineReader } from "./OnlineReader";
import { OfflineLibrary } from "./OfflineLibrary";
import { WorkDetail } from "./WorkDetail";
import { EntityPage } from "./EntityPage";
import { SavePage } from "./SavePage";
import { JobsPage } from "./JobsPage";
import { SourceSavePage } from "./SourceSavePage";
import { type BrowserSource } from "./sourceBrowser";
import { UpdateCheckPage } from "./UpdateCheckPage";
import { homePage, NavigationProvider, useAppHistory, type AppPage, type LibraryPage } from "./appHistory";
import { forgetServerImages } from "./images";
import { flushLocalReading, localReadingKey, setReadingScope } from "./localReading";
import { useLocalReadingsReady } from "./recentReading";
import { statusQueryKey } from "./workList";
import { forgetFavoriteChanges } from "./favorites";
import { forgetWatchChanges } from "./watching";
import { clearNotice, useEditNotice } from "./editNotice";
import { useEpubFinished } from "./epubs";
import { stopBulkSave, useBulkSave } from "./bulkSave";
import { readingScopeFor } from "./lastReadingScope";
import { adoptShelf, connectedShelf } from "./shelf";
import { defaultPcSearch, getPcStatus, lookupPcWork, sameReadingScope, type OfflineWork, type PcConnectionStatus, type PcSearchCriteria, type PcWork, type ReadingScope } from "./pcApi";
import { handleReaderKeyboard } from "./readerKeyboard";
import { PullIndicator, usePullToRefresh } from "./pullToRefresh";
import { ReaderBehaviorControls, ReaderTypeControls } from "./ReaderSettings";
import { READER_FONTS, readerTypeFont, readerTypeNumber } from "@shared/readerType";
import { defaultReaderBehavior, defaultReaderType, loadReaderBehavior, readerFonts, saveReaderBehavior, typeLimits, type ReaderBehavior, type ReaderTheme, type ReaderType } from "./readerPrefs";
import { loadRememberedSort, loadSavedConditions, saveRememberedSort, saveSavedConditions, type FixedSort, type SavedCondition } from "./librarySort";

type IconName = "computer" | "book" | "collect" | "settings" | "menu";

const preview = {
  title: "雨のあと、栞をはさむ",
  author: "piep 読書画面サンプル",
  pages: [
    { heading: "雨のあと", paragraphs: [
      "雨が止むころ、窓辺に置いた本の表紙が少しだけ明るくなった。読みかけのページには、昨夜は気づかなかった短い一文がある。",
      "急いで先へ進む必要はない。指先で栞の端をそろえ、もう一度、最初の行に目を戻した。",
      "外では濡れた道を自転車が走っていく。部屋の中には、ページをめくる小さな音だけが残った。",
    ] },
    { heading: "次のページ", paragraphs: [
      "物語の続きは、いつでも同じ場所で待っている。けれど読む人の気持ちは、そのたびに少しずつ違う。",
      "昨日は通り過ぎた言葉が、今日は立ち止まる理由になる。そんな変化を確かめながら、本を閉じる時間もまた読書の一部なのだと思った。",
    ] },
    { heading: "栞の場所", paragraphs: [
      "夕方になって、雲の間から細い光が差した。栞をはさみ、本を机の上へ戻す。",
      "次に開くときも、このページから始めよう。",
    ] },
  ],
} as const;

const positionKey = "piep.android.preview.page";
const fontKey = "piep.android.reader.font-size";
const lineHeightKey = "piep.android.reader.line-height";
const readerWidthKey = "piep.android.reader.width";
const fontFamilyKey = "piep.android.reader.font-family";
const readerThemeKey = "piep.android.reader.theme";
const appearanceKey = "piep.android.appearance";
const pagingModeKey = "piep.android.library.paging-mode";
const continueShelfKey = "piep.android.library.continue-shelf";

type Appearance = "auto" | "light" | "dark";
type PagingMode = "auto" | "pages";

function storedChoice<T extends string>(key: string, fallback: T, options: readonly T[]): T {
  try { const value = window.localStorage.getItem(key); return options.find((option) => option === value) ?? fallback; }
  catch { return fallback; }
}

function storedValue(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function storedNumber(key: string, fallback: number, minimum: number, maximum: number) {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= minimum && value <= maximum ? value : fallback;
  } catch {
    return fallback;
  }
}

function storeSetting(key: string, value: string): void {
  try { window.localStorage.setItem(key, value); } catch { /* ストレージが使えなくても続ける。 */ }
}

function Icon({ name }: { name: IconName }) {
  const Component = { computer: Icons.library, book: Icons.offlineShelf, collect: Icons.collect, settings: Icons.settings, menu: Icons.appMenu }[name];
  return <Component className="icon" aria-hidden="true" />;
}

const sections: { id: Section; label: string; icon: IconName }[] = [
  { id: "pc", label: "ライブラリ", icon: "computer" },
  { id: "offline", label: "端末内", icon: "book" },
  { id: "saves", label: "保存", icon: "collect" },
  { id: "settings", label: "設定", icon: "settings" },
];

/** 「保存」から開く画面。下メニューではまとめて一つの行き先になる。 */
const SAVE_PAGES = new Set<AppPage["name"]>(["saves", "jobs", "updates", "browse"]);

function App() {
  const mainRef = useRef<HTMLElement>(null);
  const { entry, depth, push, replace, back, restart } = useAppHistory(mainRef);
  const currentPage = entry.page;
  const section: Section = currentPage.name === "offline" ? "offline" : currentPage.name === "settings" ? "settings" : SAVE_PAGES.has(currentPage.name) ? "saves" : "pc";
  // 本棚を離れても、戻ったときの条件は保つ。
  const lastLibrary = useRef<LibraryPage>(homePage);
  if (currentPage.name === "library") lastLibrary.current = currentPage;
  const selectedWork = entry.detail;
  const onlineWork = entry.reader?.kind === "online" ? entry.reader.work : null;
  const offlineWork = entry.reader?.kind === "offline" ? entry.reader.work : null;
  const offlineStartPage = entry.reader?.kind === "offline" ? entry.reader.page : undefined;
  const reading = entry.reader?.kind === "preview";
  const [exitHint, setExitHint] = useState(false);
  const lastBackAt = useRef(0);
  const [scrolledFar, setScrolledFar] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const sidebarFirstControlRef = useRef<HTMLButtonElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const sidebarWasOpenRef = useRef(false);
  const readerOverlayRef = useRef<HTMLDivElement>(null);
  const previewScrollRef = useRef<HTMLElement>(null);
  const previewKeyboardPageChange = useRef(false);
  const previewKeyboardEnd = useRef(false);
  const readerReturnFocusRef = useRef<HTMLElement | null>(null);
  const detailOverlayRef = useRef<HTMLDivElement>(null);
  const detailReturnFocusRef = useRef<HTMLElement | null>(null);
  const [savedRevision, setSavedRevision] = useState(0);
  const queryClient = useQueryClient();
  // つながっていない間は定期的に確かめ、戻ったらそのまま本棚を出す。
  const statusQuery = useQuery({
    queryKey: statusQueryKey,
    queryFn: getPcStatus,
    enabled: isTauri(),
    staleTime: 15_000,
    // 画面に戻ったら確かめ直す。つないだままでも、サーバー側で棚へ切り替わったことに気づける。
    refetchOnWindowFocus: true,
    retry: false,
    refetchInterval: (query) => onlineWork || !query.state.data?.reachable ? 15_000 : false,
  });
  const pcConnection = statusQuery.data ?? null;
  // 本文を棚から読めるかは、接続の状態が決める。読む画面が開く前に揃える。
  adoptShelf(pcConnection);
  const readingShelf = connectedShelf();
  useEffect(() => {
    if (readingShelf) void refreshReading(0);
  }, [readingShelf]);
  const setPcConnection = useCallback((next: PcConnectionStatus | null | ((old: PcConnectionStatus | null) => PcConnectionStatus | null)) => {
    queryClient.setQueryData<PcConnectionStatus | null>(statusQueryKey, (old) => typeof next === "function" ? next(old ?? null) : next);
  }, [queryClient]);
  // 接続先や棚・利用者が変わったら、前の一覧・カーソル・詳細・本文を引きずらない。
  const serverUrl = statusQuery.data === undefined ? undefined : statusQuery.data?.url ?? null;
  const shelfScope = connectedShelf();
  const shownServer = useRef(serverUrl);
  const shownScope = useRef<ReadingScope | null>(null);
  useEffect(() => {
    if (serverUrl === undefined) return;
    setReadingScope(readingScopeFor(statusQuery.data ?? null, shelfScope));
    const previous = shownServer.current;
    const serverChanged = previous !== undefined && previous !== serverUrl;
    const readerChanged = shownScope.current && shelfScope && !sameReadingScope(shownScope.current, shelfScope);
    shownServer.current = serverUrl;
    if (shelfScope || serverChanged) shownScope.current = shelfScope;
    if (!serverChanged && !readerChanged) return;
    forgetServerImages();
    forgetFavoriteChanges();
    forgetWatchChanges();
    restart();
    const fromServer = (query: { queryKey: readonly unknown[] }) => query.queryKey[0] !== statusQueryKey[0] && query.queryKey[0] !== "offline-works";
    void queryClient.cancelQueries({ predicate: fromServer }).then(() => queryClient.resetQueries({ predicate: fromServer }));
  }, [serverUrl, shelfScope, statusQuery.data, queryClient, restart]);
  const [appUpdate, setAppUpdate] = useAppUpdate();
  const [page, setPage] = useState(() => storedNumber(positionKey, 0, 0, preview.pages.length - 1));
  // 選んだときだけ保存する。保存しておかなければ、既定を変えたときにそのまま効く。
  const [readerType, setReaderType] = useState<ReaderType>(() => {
    const defaults = defaultReaderType();
    return {
      fontSize: readerTypeNumber(storedValue(fontKey), typeLimits.fontSize, defaults.fontSize),
      lineHeight: readerTypeNumber(storedValue(lineHeightKey), typeLimits.lineHeight, defaults.lineHeight),
      readerWidth: readerTypeNumber(storedValue(readerWidthKey), typeLimits.readerWidth, defaults.readerWidth),
      fontFamily: readerTypeFont(storedValue(fontFamilyKey), readerFonts, defaults.fontFamily),
      readerTheme: storedChoice<ReaderTheme>(readerThemeKey, defaults.readerTheme, ["white", "paper", "night"]),
    };
  });
  const [readerBehavior, setReaderBehavior] = useState<ReaderBehavior>(loadReaderBehavior);
  const [rememberedSort, setRememberedSort] = useState<FixedSort>(loadRememberedSort);
  const [savedConditions, setSavedConditions] = useState<SavedCondition[]>(loadSavedConditions);
  const { fontSize, lineHeight, readerWidth, fontFamily, readerTheme } = readerType;
  const [appearance, setAppearance] = useState<Appearance>(() => storedChoice(appearanceKey, "auto", ["auto", "light", "dark"]));
  const [pagingMode, setPagingMode] = useState<PagingMode>(() => storedChoice(pagingModeKey, "auto", ["auto", "pages"]));
  const [continueShelf, setContinueShelf] = useState<"show" | "hide">(() => storedChoice(continueShelfKey, "show", ["show", "hide"]));
  const readerOpen = onlineWork !== null || offlineWork !== null || reading;
  // 読んで戻ったら、シリーズやコレクションの「続きを読む」を今の位置に合わせる。
  const wasReading = useRef(false);
  useEffect(() => {
    if (wasReading.current && !readerOpen) void sendReading().then(() => queryClient.invalidateQueries({ predicate: ({ queryKey: [name] }) => name === "entity-detail" || name === "collection" }));
    wasReading.current = readerOpen;
  }, [readerOpen, queryClient]);
  // 読書の記録は SQLite から読む。開く前に読み終えておき、位置や表示が後から変わらないようにする。
  const recordsReady = useLocalReadingsReady([selectedWork?.work, onlineWork, offlineWork?.work]);
  const detailOpen = selectedWork !== null;

  useLayoutEffect(() => {
    if (!reading || !previewKeyboardPageChange.current) return;
    previewKeyboardPageChange.current = false;
    const viewport = previewScrollRef.current;
    if (previewKeyboardEnd.current && viewport) viewport.scrollTop = viewport.scrollHeight;
    previewKeyboardEnd.current = false;
    viewport?.focus();
  }, [page, reading]);

  useEffect(() => {
    const androidWindow = window as Window & {
      piepAndroidAppearance?: { systemTopInsetPx?: () => number; systemBottomInsetPx?: () => number };
      piepAndroidSystemInsets?: (topPx: number, bottomPx: number) => void;
    };
    const root = document.documentElement;
    const applyInsets = (topPx: number, bottomPx: number) => {
      const scale = window.devicePixelRatio || 1;
      root.style.setProperty("--piep-android-top-inset", `${Math.max(0, topPx / scale)}px`);
      root.style.setProperty("--piep-android-bottom-inset", `${Math.max(0, bottomPx / scale)}px`);
    };
    androidWindow.piepAndroidSystemInsets = applyInsets;
    applyInsets(androidWindow.piepAndroidAppearance?.systemTopInsetPx?.() ?? 0,
      androidWindow.piepAndroidAppearance?.systemBottomInsetPx?.() ?? 0);
    return () => {
      delete androidWindow.piepAndroidSystemInsets;
      root.style.removeProperty("--piep-android-top-inset");
      root.style.removeProperty("--piep-android-bottom-inset");
    };
  }, []);

  // 戻るの順: 開いている小さな面 → 履歴。履歴の端では、誤って閉じないよう一度知らせる。
  useEffect(() => {
    const backWindow = window as Window & { piepAndroidBack?: () => boolean; piepAndroidReaderLayerBack?: () => boolean };
    backWindow.piepAndroidBack = () => {
      if (window.piepAndroidScannerBack?.()) return true;
      if ((window as Window & { piepAndroidSortBack?: () => boolean }).piepAndroidSortBack?.()) return true;
      if (readerOpen && backWindow.piepAndroidReaderLayerBack?.()) return true;
      if (sidebarOpen) { setSidebarOpen(false); return true; }
      if (!detailOpen && !readerOpen && (window as Window & { piepAndroidSourceBack?: () => boolean }).piepAndroidSourceBack?.()) return true;
      if (back()) return true;
      const now = Date.now();
      if (now - lastBackAt.current < 2000) return false;
      lastBackAt.current = now;
      setExitHint(true);
      return true;
    };
    return () => { delete backWindow.piepAndroidBack; };
  }, [readerOpen, detailOpen, sidebarOpen, back]);

  useEffect(() => {
    if (!exitHint) return;
    const timer = window.setTimeout(() => setExitHint(false), 2000);
    return () => window.clearTimeout(timer);
  }, [exitHint]);
  useEffect(() => { setExitHint(false); }, [entry.id]);

  useEffect(() => {
    const scroller = mainRef.current;
    if (!scroller) return;
    // 戻ろうとして上へ動かしたときだけ出す。下へ読み進めているあいだと、止まって少したったら引っ込める。
    // 出しっぱなしにすると、カードの右下のボタンや下メニューに重なる。
    let last = scroller.scrollTop;
    let climbed = 0;
    let idle: number | undefined;
    const update = () => {
      const top = scroller.scrollTop;
      const delta = top - last;
      last = top;
      window.clearTimeout(idle);
      if (top <= 1400 || delta > 4) { climbed = 0; setScrolledFar(false); return; }
      if (delta < 0) climbed -= delta;
      if (climbed > 48) setScrolledFar(true);
      idle = window.setTimeout(() => { climbed = 0; setScrolledFar(false); }, 3200);
    };
    scroller.addEventListener("scroll", update, { passive: true });
    return () => { scroller.removeEventListener("scroll", update); window.clearTimeout(idle); };
  }, []);

  // 回転してサイドバーが常設になったら、開いたままの状態を残さない。
  useEffect(() => {
    const drawer = window.matchMedia("(max-width: 599px), (max-width: 900px) and (orientation: portrait)");
    const closeOnChange = () => setSidebarOpen(false);
    drawer.addEventListener("change", closeOnChange);
    return () => drawer.removeEventListener("change", closeOnChange);
  }, []);

  useEffect(() => {
    const wasOpen = sidebarWasOpenRef.current;
    sidebarWasOpenRef.current = sidebarOpen;
    if (!sidebarOpen && !wasOpen) return;

    let frame = 0;
    let timeout = 0;
    let transitioningSidebar: HTMLElement | null = null;
    let onTransitionEnd: ((event: TransitionEvent) => void) | null = null;
    const focusSidebarControl = () => {
      if (transitioningSidebar?.isConnected
        && transitioningSidebar.classList.contains("mobile-open")
        && getComputedStyle(transitioningSidebar).visibility === "visible") {
        sidebarFirstControlRef.current?.focus({ preventScroll: true });
      }
    };

    frame = window.requestAnimationFrame(() => {
      if (sidebarOpen) {
        transitioningSidebar = document.getElementById("app-navigation");
        if (!transitioningSidebar?.classList.contains("mobile-open")) return;
        onTransitionEnd = (event) => {
          if (event.target !== transitioningSidebar || event.propertyName !== "transform") return;
          window.clearTimeout(timeout);
          transitioningSidebar?.removeEventListener("transitionend", onTransitionEnd!);
          onTransitionEnd = null;
          focusSidebarControl();
        };
        transitioningSidebar.addEventListener("transitionend", onTransitionEnd);
        timeout = window.setTimeout(() => {
          if (transitioningSidebar && onTransitionEnd) {
            transitioningSidebar.removeEventListener("transitionend", onTransitionEnd);
            onTransitionEnd = null;
          }
          focusSidebarControl();
        }, 300);
      } else if (section === "pc") {
        sidebarToggleRef.current?.focus({ preventScroll: true });
      } else {
        document.querySelector<HTMLButtonElement>(".bottom-item[aria-current='page']")?.focus({ preventScroll: true });
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
      if (transitioningSidebar && onTransitionEnd) {
        transitioningSidebar.removeEventListener("transitionend", onTransitionEnd);
      }
    };
  }, [sidebarOpen, section]);

  useEffect(() => {
    const viewport = window.visualViewport;
    const androidWindow = window as Window & {
      piepAndroidAppearance?: { imeInsetPx?: () => number };
      piepAndroidImeInset?: (insetPx: number) => void;
    };

    const root = document.documentElement;
    const updateKeyboardInset = () => {
      const viewportInset = viewport ? Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height) : 0;
      const nativeInsetPx = androidWindow.piepAndroidAppearance?.imeInsetPx?.() ?? 0;
      const nativeInset = Number.isFinite(nativeInsetPx) ? Math.max(0, nativeInsetPx / window.devicePixelRatio) : 0;
      const obscuredBottom = Math.max(viewportInset, nativeInset);
      root.style.setProperty("--piep-visual-viewport-bottom-inset", `${obscuredBottom}px`);
      window.dispatchEvent(new Event("piep-keyboard"));
    };

    androidWindow.piepAndroidImeInset = updateKeyboardInset;
    viewport?.addEventListener("resize", updateKeyboardInset);
    viewport?.addEventListener("scroll", updateKeyboardInset);
    updateKeyboardInset();
    return () => {
      viewport?.removeEventListener("resize", updateKeyboardInset);
      viewport?.removeEventListener("scroll", updateKeyboardInset);
      delete androidWindow.piepAndroidImeInset;
      root.style.removeProperty("--piep-visual-viewport-bottom-inset");
    };
  }, []);

  useEffect(() => {
    if (readerOpen) readerOverlayRef.current?.querySelector("button")?.focus();
    else if (readerReturnFocusRef.current) {
      readerReturnFocusRef.current.focus();
      readerReturnFocusRef.current = null;
    }
  }, [readerOpen]);

  useEffect(() => {
    if (detailOpen) detailOverlayRef.current?.querySelector("button")?.focus();
    else if (detailReturnFocusRef.current) {
      detailReturnFocusRef.current.focus();
      detailReturnFocusRef.current = null;
    }
  }, [detailOpen]);

  useEffect(() => {
    if (!readerOpen && !detailOpen) return;
    const handleModalKeys = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (readerOpen) {
          const backWindow = window as Window & { piepAndroidReaderLayerBack?: () => boolean };
          if (!backWindow.piepAndroidReaderLayerBack?.()) back();
        } else {
          back();
        }
        event.preventDefault();
        return;
      }
      if (event.key !== "Tab") return;
      const overlay = readerOpen ? readerOverlayRef.current : detailOverlayRef.current;
      if (!overlay) return;
      const scope = overlay.querySelector<HTMLElement>('[role="dialog"]') ?? overlay;
      const focusable = [...scope.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      )].filter((element) => element.getAttribute("aria-hidden") !== "true");
      if (!focusable.length) {
        event.preventDefault();
        scope.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !scope.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !scope.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", handleModalKeys);
    return () => window.removeEventListener("keydown", handleModalKeys);
  }, [readerOpen, detailOpen, back]);

  useEffect(() => {
    if (!sidebarOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSidebarOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [sidebarOpen]);

  const showLibrary = (page: LibraryPage) => {
    setSidebarOpen(false);
    push({ page, detail: null, reader: null });
  };

  const showSection = (next: Section) => {
    setSidebarOpen(false);
    if (next === "saves" && currentPage.name !== "saves") { push({ page: { name: "saves", shared: null }, detail: null, reader: null }); return; }
    if (next === section && next !== "pc") { mainRef.current?.scrollTo({ top: 0, behavior: "smooth" }); return; }
    if (next === "pc") {
      if (currentPage.name === "library") mainRef.current?.scrollTo({ top: 0, behavior: "smooth" });
      else showLibrary(lastLibrary.current);
      return;
    }
    push({ page: next === "offline" ? { name: "offline", tab: "works", groupId: null } : { name: "settings" }, detail: null, reader: null });
  };

  const showBrowser = (source: BrowserSource) => {
    setSidebarOpen(false);
    const page = { name: "browse" as const, source };
    // 取得元の切り替えは同じ画面の中のこと。戻るたびに取得元を行き来させない。
    if (currentPage.name === "browse") replace({ page });
    else push({ page, detail: null, reader: null });
  };

  const showUpdates = () => {
    setSidebarOpen(false);
    push({ page: { name: "updates" }, detail: null, reader: null });
  };

  const showJobs = () => {
    setSidebarOpen(false);
    push({ page: { name: "jobs" }, detail: null, reader: null });
  };

  // ほかのアプリの共有で受け取った文字列は、入力欄に置いた画面を開くだけにする。送るのは利用者が押したとき。
  const onSavesPage = useRef(false);
  onSavesPage.current = currentPage.name === "saves" && !entry.detail && !entry.reader;
  useEffect(() => {
    const shareWindow = window as Window & { piepAndroidShare?: { take?: () => string | null }; piepAndroidShared?: () => void };
    const receive = () => {
      const text = shareWindow.piepAndroidShare?.take?.();
      if (!text) return;
      setSidebarOpen(false);
      const patch = { page: { name: "saves" as const, shared: { text, at: Date.now() } }, detail: null, reader: null };
      if (onSavesPage.current) replace(patch);
      else push(patch);
    };
    shareWindow.piepAndroidShared = receive;
    receive();
    return () => { delete shareWindow.piepAndroidShared; };
  }, [push, replace]);

  // 押された知らせの画面を開く。作品は、本棚につながるのを待って探す。
  const [openedNotice, setOpenedNotice] = useState<NoticeTarget | null>(null);
  const [updateOpened, setUpdateOpened] = useState(0);
  useEffect(() => {
    const receive = () => { const target = takeOpenedNotice(); if (target) setOpenedNotice(target); };
    window.piepAndroidNoticeOpened = receive;
    receive();
    return () => { delete window.piepAndroidNoticeOpened; };
  }, []);
  const connecting = statusQuery.isPending;
  useEffect(() => {
    if (!openedNotice || (openedNotice.page === "work" && connecting)) return;
    setOpenedNotice(null);
    setSidebarOpen(false);
    if (openedNotice.page === "appUpdate") {
      setUpdateOpened((times) => times + 1);
      push({ page: { name: "settings" }, detail: null, reader: null });
      return;
    }
    // 閉じている間に増えた作品を、前に読んだ一覧のまま見せない。
    refreshAfterSave(queryClient, "");
    const show = (page: AppPage, work: PcWork | null = null) => push({ page, detail: work && { work, offline: false }, reader: null });
    if (openedNotice.page !== "work") {
      show(openedNotice.page === "library" ? homePage : openedNotice.page === "saves" ? { name: "jobs" } : { name: "updates" });
      return;
    }
    void lookupPcWork(openedNotice.source, openedNotice.sourceId).catch(() => null).then((work) => show(homePage, work));
  }, [openedNotice, connecting, push, queryClient]);

  const changeReaderType = (patch: Partial<ReaderType>) => {
    setReaderType((old) => ({ ...old, ...patch }));
    if (patch.fontSize !== undefined) storeSetting(fontKey, String(patch.fontSize));
    if (patch.lineHeight !== undefined) storeSetting(lineHeightKey, String(patch.lineHeight));
    if (patch.readerWidth !== undefined) storeSetting(readerWidthKey, String(patch.readerWidth));
    if (patch.fontFamily !== undefined) storeSetting(fontFamilyKey, patch.fontFamily);
    if (patch.readerTheme !== undefined) storeSetting(readerThemeKey, patch.readerTheme);
  };

  const changeReaderBehavior = (patch: Partial<ReaderBehavior>) => {
    setReaderBehavior((old) => {
      const next = { ...old, ...patch };
      saveReaderBehavior(next);
      return next;
    });
  };

  const changeRememberedSort = (sort: FixedSort) => {
    setRememberedSort(sort);
    saveRememberedSort(sort);
  };

  const resetReaderSettings = () => {
    const defaults = defaultReaderType();
    for (const key of [fontKey, lineHeightKey, readerWidthKey, fontFamilyKey, readerThemeKey]) {
      try { window.localStorage.removeItem(key); } catch { /* ストレージが使えなくても続ける。 */ }
    }
    setReaderType(defaults);
    setReaderBehavior(defaultReaderBehavior);
    saveReaderBehavior(defaultReaderBehavior);
  };

  const changeSavedConditions = (next: SavedCondition[]) => {
    setSavedConditions(next);
    saveSavedConditions(next);
  };

  const saveCondition = (name: string, criteria: PcSearchCriteria) => {
    const existing = savedConditions.find((item) => item.name === name);
    const entry: SavedCondition = { id: existing?.id ?? `${Date.now()}`, name, criteria };
    changeSavedConditions(existing ? savedConditions.map((item) => item === existing ? entry : item) : [...savedConditions, entry]);
  };

  const showShelf = (shelf: Shelf) => {
    if (shelf === "reading" || shelf === "finished") { showLibrary({ ...homePage, shelf }); return; }
    showLibrary({ ...homePage, criteria: { ...defaultPcSearch, favorite: shelf === "favorite", revision: shelf === "revised" ? "revised" : "" } });
  };

  /** 最近保存した順の本棚。 */
  const showNewest = () => showLibrary({ ...homePage, criteria: { ...defaultPcSearch, sort: "saved:desc" } });

  const showPreview = () => {
    readerReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSidebarOpen(false);
    push({ reader: { kind: "preview" } });
  };

  const openOnlineWork = (work: PcWork) => {
    readerReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    push({ reader: { kind: "online", work } });
  };

  const openOnlineDetail = (work: PcWork) => {
    detailReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    push({ detail: { work, offline: false } });
  };

  const openOfflineWork = (work: OfflineWork, page?: number) => {
    readerReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    push({ reader: { kind: "offline", work, page } });
  };

  const openOfflineDetail = (work: OfflineWork) => {
    detailReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    push({ detail: { work: work.work, offline: true, snapshot: work } });
  };

  const startReading = () => {
    if (!selectedWork) return;
    readerReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    push({ reader: selectedWork.offline ? { kind: "offline", work: selectedWork.snapshot } : { kind: "online", work: selectedWork.work } });
  };

  const closeDetail = () => { back(); };
  const savedWorkChanged = () => setSavedRevision((revision) => revision + 1);
  // 一覧の一番上で下へ引くと読み込み直す。サーバーの一覧は接続の確認ごと取り直し、端末内は保存の一覧を読み直す。
  const refreshList = currentPage.name === "library" || currentPage.name === "entity" || currentPage.name === "saves" || currentPage.name === "jobs" || currentPage.name === "updates"
    ? () => queryClient.refetchQueries({ type: "active" })
    : currentPage.name === "offline" ? savedWorkChanged : null;
  const listPull = usePullToRefresh(mainRef, mainRef, readerOpen || detailOpen ? null : refreshList);

  const closeReader = () => { back(); };

  // 圏外で読んだ位置を、アプリへ戻るたびに届ける。
  useEffect(() => {
    if (!isTauri()) return;
    const deliver = () => {
      if (document.visibilityState === "visible") void sendReading();
      else void flushLocalReading();
    };
    document.addEventListener("visibilitychange", deliver);
    return () => document.removeEventListener("visibilitychange", deliver);
  }, []);
  useEffect(() => { try { window.localStorage.setItem(positionKey, String(page)); } catch { /* ストレージが使えなくても続ける。 */ } }, [page]);
  useEffect(() => { try { window.localStorage.setItem(pagingModeKey, pagingMode); } catch { /* ストレージが使えなくても続ける。 */ } }, [pagingMode]);
  useEffect(() => { try { window.localStorage.setItem(continueShelfKey, continueShelf); } catch { /* ストレージが使えなくても続ける。 */ } }, [continueShelf]);
  useEffect(() => {
    document.documentElement.dataset.piepAppearance = appearance;
    try { window.localStorage.setItem(appearanceKey, appearance); } catch { /* ストレージが使えなくても続ける。 */ }
  }, [appearance]);
  useSystemBars(appearance, readerOpen ? readerTheme : null);

  useEffect(() => {
    if (!isTauri() || !pcConnection?.paired || section !== "offline") return;
    let active = true;
    const check = () => { void getPcStatus().then((next) => { if (active) setPcConnection(next); }).catch(() => { if (active) setPcConnection((old) => old ? { ...old, reachable: false, issue: "offline" } : old); }); };
    check();
    const timer = window.setInterval(check, 30_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [section, pcConnection?.paired, setPcConnection]);

  const canBrowseServer = Boolean(pcConnection?.reachable);
  const canWriteFavorites = canBrowseServer && pcConnection?.shelf?.mutations === true;
  const navigation = useMemo(() => ({ entry, depth, push, replace, back, canBrowseServer, canWriteFavorites }), [entry, depth, push, replace, back, canBrowseServer, canWriteFavorites]);
  const failedSaves = useSaveRequests(false).data?.items.filter((item) => saveState(item).tone === "failed").length ?? 0;
  const editNotice = useEditNotice();
  const bulkSave = useBulkSave();
  useEpubFinished();

  const readerProps = { type: readerType, behavior: readerBehavior, onBack: closeReader, onTypeChange: changeReaderType, onBehaviorChange: changeReaderBehavior, backLabel: selectedWork ? "作品詳細に戻る" : "作品一覧に戻る" };
  const activeReader = !recordsReady ? null : offlineWork
    ? <OnlineReader key={`saved:${localReadingKey(offlineWork.work)}`} work={offlineWork.work} offline offlineCollections={offlineWork.collections ?? []} offlineAuthorCover={Boolean(offlineWork.hasAuthorCover)} snapshotGeneration={offlineWork.savedAtMs} startPage={offlineStartPage} {...readerProps} />
    : onlineWork
      ? <OnlineReader key={`pc:${localReadingKey(onlineWork)}:${entry.reader?.kind === "online" ? entry.reader.version ?? "latest" : "latest"}`} selectedVersion={entry.reader?.kind === "online" ? entry.reader.version : undefined} work={onlineWork} onSaved={savedWorkChanged} {...readerProps} />
      : reading ? (
      <div className={`reader-screen reader-theme--${readerTheme} reader-bars--pinned`}>
        <header className="reader-toolbar">
          <button className="reader-icon-button" onClick={closeReader} aria-label="ライブラリに戻る"><Icons.navigateUp aria-hidden="true" /></button>
          <span className="reader-toolbar-title">表示サンプル</span>
          <button className="reader-icon-button" onClick={() => changeReaderType({ fontSize: fontSize >= typeLimits.fontSize.max ? typeLimits.fontSize.min : fontSize + 2 })} aria-label="文字を大きくする"><Icons.add aria-hidden="true" /></button>
        </header>
        <main className="reader-scroll" key={page} ref={previewScrollRef} tabIndex={0} aria-label="表示サンプルの本文。Page Up、Page Down、左右矢印、Spaceで移動" onKeyDown={(event) => handleReaderKeyboard(event, page, preview.pages.length, (next, edge) => { previewKeyboardPageChange.current = true; previewKeyboardEnd.current = edge === "end"; setPage(next); })}>
            <article className="reading-paper" style={{ fontFamily: READER_FONTS[fontFamily].family, maxWidth: `${readerWidth}px`, fontSize: `${fontSize}px`, lineHeight }}>
            <div className="reader-eyebrow">PIEP · READING PREVIEW</div>
            {page === 0 && <><h1>{preview.title}</h1><p className="reader-author">{preview.author}</p><div className="reader-rule" /></>}
            <h2>{preview.pages[page].heading}</h2>
            {preview.pages[page].paragraphs.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
          </article>
        </main>
        <footer className="reader-sample-footer">
          <button onClick={() => setPage((value) => Math.max(0, value - 1))} disabled={page === 0}>前のページ</button>
          <span aria-live="polite">{page + 1} / {preview.pages.length}</span>
          <button onClick={() => setPage((value) => Math.min(preview.pages.length - 1, value + 1))} disabled={page === preview.pages.length - 1}>次のページ</button>
        </footer>
      </div>
    ) : null;

  return (
    <NavigationProvider value={navigation}>
    <div className={`app-shell app-shell--${section}`} aria-hidden={readerOpen || detailOpen} inert={readerOpen || detailOpen}>
      <AppSidebar open={sidebarOpen} section={section} page={currentPage} status={pcConnection} savedConditions={savedConditions} firstControlRef={sidebarFirstControlRef} onSection={showSection} onShelf={showShelf} onBrowse={showBrowser} onUpdates={showUpdates} onJobs={showJobs} failed={failedSaves} onCondition={(condition) => showLibrary({ ...homePage, criteria: condition.criteria })} onRemoveCondition={(condition) => changeSavedConditions(savedConditions.filter((item) => item !== condition))} />
      <div className="main-column">
        <header className="mobile-header"><button ref={sidebarToggleRef} className="sidebar-toggle" type="button" onClick={() => setSidebarOpen((open) => !open)} aria-label={sidebarOpen ? "サイドバーを閉じる" : "サイドバーを開く"} aria-expanded={sidebarOpen} aria-controls="app-navigation"><Icon name="menu" /></button><PiepLockup size={22} /></header>
        {sidebarOpen && <button className="mobile-sidebar-scrim" type="button" onClick={() => setSidebarOpen(false)} aria-label="サイドバーを閉じる" />}
        {/* 一覧の上端に高さ 0 の足場を置き、そこから吊るす。上の見出しの高さや端末の余白に依らず、必ず一覧の上に乗る。 */}
        <div className="scroll-top-anchor"><PullIndicator {...listPull} />{scrolledFar && <button className="scroll-top" type="button" onClick={() => { setScrolledFar(false); mainRef.current?.scrollTo({ top: 0, behavior: "smooth" }); }}><Icons.up aria-hidden="true" />一番上へ</button>}</div>
        <main className={currentPage.name === "browse" ? "main-content main-content--browser" : "main-content"} ref={mainRef}>
          {currentPage.name === "browse" && <SourceSavePage key={currentPage.source} source={currentPage.source} covered={sidebarOpen || detailOpen || readerOpen} onSource={showBrowser} onOpenRequests={showJobs} />}
          {currentPage.name === "library" && <AppUpdateNotice info={appUpdate} onOpenSettings={() => showSection("settings")} />}
          {currentPage.name === "library" && <PcLibrary page={currentPage} status={pcConnection} statusLoading={isTauri() && statusQuery.isPending} onOpenWork={openOnlineWork} onOpenDetail={openOnlineDetail} onGoToSettings={() => showSection("settings")} onSaved={savedWorkChanged} onSaveCondition={saveCondition} savedRevision={savedRevision} pagingMode={pagingMode} showContinue={continueShelf === "show"} rememberedSort={rememberedSort} onRememberedSortChange={changeRememberedSort} />}
          {currentPage.name === "entity" && <EntityPage key={`${currentPage.kind}:${currentPage.source}:${currentPage.key}`} page={currentPage} status={pcConnection} savedRevision={savedRevision} pagingMode={pagingMode} onOpenWork={openOnlineWork} onOpenDetail={openOnlineDetail} onSaved={savedWorkChanged} />}
          {currentPage.name === "offline" && <OfflineLibrary page={currentPage} onOpenWork={openOfflineWork} onOpenDetail={openOfflineDetail} onShowPc={() => showSection("pc")} onRemoved={savedWorkChanged} savedRevision={savedRevision} pagingMode={pagingMode} rememberedSort={rememberedSort} onRememberedSortChange={changeRememberedSort} />}
          {currentPage.name === "updates" && <UpdateCheckPage onShowWorks={showNewest} />}
          {currentPage.name === "saves" && <SavePage page={currentPage} status={pcConnection} onSharedDone={() => replace({ page: { name: "saves", shared: null } })} onOpenWork={openOnlineWork} onOpenDetail={openOnlineDetail} onOpenList={showBrowser} onOpenPage={showBrowser} onShowJobs={showJobs} onShowUpdates={showUpdates} onShowLibrary={showNewest} onShowSettings={() => showSection("settings")} />}
          {currentPage.name === "jobs" && <JobsPage onOpenDetail={openOnlineDetail} onOpenPage={showBrowser} />}
          {currentPage.name === "settings" && <>
            <div className="settings-page">
              <h1 className="settings-title">設定</h1>
              <h2 className="settings-group">接続</h2>
              <PcConnectionSettings status={pcConnection} onStatusChange={setPcConnection} />
              <NoticeSettings connected={pcConnection?.paired === true} />
              <h2 className="settings-group">読書</h2>
              <section className="settings-card"><div className="setting-title"><div><h2>読書の表示</h2><p>読書中も右上のボタンから変えられます。</p></div></div><ReaderTypeControls value={readerType} onChange={changeReaderType} /><div className="settings-actions"><button className="secondary-button" onClick={resetReaderSettings}>初期値に戻す</button><button className="secondary-button" onClick={showPreview}>表示サンプルで試す</button></div></section>
              <section className="settings-card"><div className="setting-title"><div><h2>読み方とページ送り</h2><p>つなげて読むかどうかと、タップ、スワイプ、音量キーでの送り方を選べます。</p></div></div><ReaderBehaviorControls value={readerBehavior} onChange={changeReaderBehavior} /></section>
              <h2 className="settings-group">表示</h2>
              <section className="settings-card"><div className="setting-choice"><span>カラーテーマ</span><div role="group" aria-label="アプリのカラーテーマ"><button className={appearance === "auto" ? "selected" : ""} aria-pressed={appearance === "auto"} onClick={() => setAppearance("auto")}>システム</button><button className={appearance === "light" ? "selected" : ""} aria-pressed={appearance === "light"} onClick={() => setAppearance("light")}>ライト</button><button className={appearance === "dark" ? "selected" : ""} aria-pressed={appearance === "dark"} onClick={() => setAppearance("dark")}>ダーク</button></div></div><div className="setting-choice"><span>作品一覧の続き</span><div role="group" aria-label="一覧の読み込み方"><button className={pagingMode === "auto" ? "selected" : ""} aria-pressed={pagingMode === "auto"} onClick={() => setPagingMode("auto")}>スクロールで自動</button><button className={pagingMode === "pages" ? "selected" : ""} aria-pressed={pagingMode === "pages"} onClick={() => setPagingMode("pages")}>ページ番号</button></div></div><div className="setting-choice"><span>続きを読む</span><div role="group" aria-label="ライブラリの「続きを読む」"><button className={continueShelf === "show" ? "selected" : ""} aria-pressed={continueShelf === "show"} onClick={() => setContinueShelf("show")}>表示する</button><button className={continueShelf === "hide" ? "selected" : ""} aria-pressed={continueShelf === "hide"} onClick={() => setContinueShelf("hide")}>表示しない</button></div></div><p className="settings-help">関連度順の検索は自動読み込みになります。ページ番号は先頭 251 ページまで選べます。「続きを読む」を表示しなくても、読みかけの作品はサイドバーの「読みかけ」から開けます。</p></section>
              <h2 className="settings-group">管理</h2>
              <AppUpdateSettings info={appUpdate} onInfo={setAppUpdate} opened={updateOpened} />
            </div>
          </>}
        </main>
        <nav className="bottom-nav" aria-label="下部ナビゲーション">{sections.map((item) => <button key={item.id} className={section === item.id ? "bottom-item active" : "bottom-item"} onClick={() => showSection(item.id)} aria-current={section === item.id ? "page" : undefined}><Icon name={item.icon} /><span>{item.label}</span>{item.id === "saves" && failedSaves > 0 && <small className="count-badge" aria-label={`失敗 ${failedSaves}件`}>{failedSaves}</small>}</button>)}</nav>
      </div>
    </div>
    {selectedWork && recordsReady && <div className="work-detail-overlay" ref={detailOverlayRef} aria-hidden={readerOpen} inert={readerOpen} onClick={(event) => { if (event.target === event.currentTarget && !readerOpen) closeDetail(); }}><WorkDetail key={`${selectedWork.offline ? "saved" : "pc"}:${selectedWork.work.id}`} selected={selectedWork} onBack={closeDetail} onRead={startReading} onSaved={savedWorkChanged} onRemoved={() => { savedWorkChanged(); if (selectedWork.offline) closeDetail(); }} savedRevision={savedRevision} /></div>}
    {activeReader && <div className="reader-overlay" ref={readerOverlayRef}>{activeReader}</div>}
    {bulkSave && !readerOpen && !detailOpen && <div className="app-toast app-toast--progress" role="group" aria-label="端末への保存"><span>{bulkSave.stopping ? "保存を中止しています" : "端末に保存中"} {bulkSave.done.toLocaleString("ja-JP")} / {bulkSave.total.toLocaleString("ja-JP")}作品</span><progress max={bulkSave.total} value={bulkSave.done} aria-label="端末への保存の進み具合" /><button type="button" disabled={bulkSave.stopping} onClick={stopBulkSave}>中止</button></div>}
    {exitHint && <div className="app-toast" role="status">もう一度押すと閉じます</div>}
    {editNotice && !exitHint && <div className="app-toast" role={editNotice.problem ? "alert" : "status"}>{editNotice.text}{editNotice.action && <button type="button" onClick={() => { const { run } = editNotice.action!; clearNotice(); run(); }}>{editNotice.action.label}</button>}</div>}
    </NavigationProvider>
  );
}

export default App;
