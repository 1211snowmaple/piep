import { useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type SetStateAction } from "react";
import {
  ActionIcon,
  Badge,
  Box,
  Button,
  Divider,
  Group,
  Loader,
  Menu,
  NumberInput,
  Progress,
  ScrollArea,
  SegmentedControl,
  Stack,
  Switch,
  Text,
  TextInput,
  ThemeIcon,
  Title,
  Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useLocalStorage } from "@mantine/hooks";
import { useQueryClient } from "@tanstack/react-query";
import { Icons, IconSize } from "@/lib/icons";
import { DangerButton } from "@/components/DangerButton";
import {
  useAppNavigate,
  useAppSearchParams,
  useRouteParams,
} from "@/app/router";
import {
  describeDownloadTarget,
  downloadTargetKey,
  followingListSource,
  listPageNumber,
  mergePageWorkItems,
  nextPagedListUrl,
  pageListSource,
  pageWorkItems,
  type PageRows,
  type SidebarItem,
} from "@/features/browser/downloadCandidates";
import { CandidateRow, EmptyCandidates } from "./CandidateRow";
import { SAVE_SOURCE_ORDER, SAVE_SOURCES, saveHistoryDetail, saveJobWork, targetLabel } from "./saveSources";
import { applyJobItemState, isPendingSave, jobItemStatesById, summarizeSaveJob } from "./saveJobRows";
import { FollowedUsersList, mergeFollowedUsers, type FollowedUserRow } from "./FollowedUsersList";
import { DEFAULT_LIST_READ_OPTIONS, MAX_LIST_INTERVAL_SECONDS, MAX_LIST_PAGES, MIN_LIST_INTERVAL_SECONDS, normalizeListReadOptions, readListPages, type ListReadStop } from "./pageListReader";
import { beginSaveDraftAnalysis, consumeListRead, isLatestSaveDraftAnalysis, readSaveDraft, subscribeSaveDraft, updateSaveDraft, type SaveJobRun, type SaveSource } from "./saveDraft";
import { errorMessage } from "@/lib/format";
import { getProvider, ProviderMark } from "@/lib/providers";
import { registerUnsavedGuard } from "@/lib/unsavedGuard";
import { useEmbeddedBrowserOverlay } from "@/features/browser/useEmbeddedBrowserOverlay";
import {
  closeStandaloneBrowser,
  destroyEmbeddedBrowser,
  getEmbeddedBrowserUrl,
  readBrowserPageUserCandidates,
  readBrowserPageWorkCandidates,
  getStandaloneBrowserUrl,
  goBackEmbeddedBrowser,
  goForwardEmbeddedBrowser,
  navigateEmbeddedBrowser,
  openEmbeddedBrowser,
  openStandaloneBrowser,
  reloadEmbeddedBrowser,
  setEmbeddedBrowserBounds,
  setEmbeddedBrowserVisible,
  type BrowserAcceleratorEvent,
  type StandaloneBrowserClosedEvent,
  type StandaloneBrowserUrlEvent,
} from "@/services/browserApi";
import { isTauriRuntime, upsertUpdateTarget } from "@/services/dbApi";
import { loadSchedule } from "@/features/updates/updateSchedule";
import { invalidateWorkSetViews } from "@/features/library/workSetInvalidation";
import { subscribeTauriEvent } from "@/services/eventBus";
import { getConnectionStatus } from "@/services/authApi";
import {
  requestOperationCancel,
  startOperation,
  useOperationJobs,
  type OperationController,
} from "@/features/jobs/operationJobs";
import { isUpdateJobActive, useUpdateJobSummaries, waitForUpdateJob } from "@/features/updates/updateJobs";
import {
  cancelUpdateJobCommand,
  getUpdateJobCommand,
  listUpdateJobItemStatesCommand,
  startSaveJobCommand,
  type UpdateJobItemState,
  type UpdateJobSnapshot,
} from "@/services/updateJobApi";

/** `person` は作者を読んだときの呼び方。作品を読んだときは null。 */
function listReadStopMessage(stop: ListReadStop, pages: number, truncated: boolean, person: string | null): string {
  if (truncated) return "件数の上限で打ち切ったページがあります。";
  if (stop === "saved") return `${person ? "登録済み" : "保存済み"}だけのページに着いたので止めました。`;
  if (stop === "end") return `新しい${person ?? "作品"}が無くなったので止めました。`;
  if (stop === "moved") return "別のページへ移ったので止めました。";
  if (stop === "cancelled") return "途中で止めました。";
  return pages > 1 ? "指定のページ数を読みました。" : "表示されている分だけです。";
}

const SAVE_RESULT_UNCONFIRMED = "作品ごとの保存結果を確認できませんでした";

async function readSaveJobRows(source: SaveSource, run: SaveJobRun, phase: "progress" | "result") {
  const states = jobItemStatesById(await listUpdateJobItemStatesCommand(run.jobId), source);
  if (readSaveDraft(source).unconfirmedJob !== run) return false;
  if (phase === "result" && [...run.itemIds].some((id) => !states.has(id))) {
    throw new Error("ジョブに預けた作品の状態が揃っていません");
  }
  updateSaveDraft(source, (draft) => ({
    ...draft,
    unconfirmedJob: phase === "result" ? null : run,
    items: draft.items.map((row) => {
      const state = states.get(row.id);
      return state && run.itemIds.has(row.id) ? applyJobItemState(row, state, phase) : row;
    }),
  }));
  return true;
}

export default function SavePage() {
  const { source: routeSource } = useRouteParams("/save/:source?");
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useAppSearchParams();
  const requestedUrl = searchParams.get("url");
  const runtime = isTauriRuntime();
  // Rust jobs keep running after this page unmounts. Read their shared state
  // when the page returns instead of relying only on this mount's saving flag.
  const operationJobs = useOperationJobs();
  const updateJobs = useUpdateJobSummaries(runtime);
  const activeLocalSave = operationJobs.some(
    (job) => job.kind === "save" && ["queued", "running", "canceling"].includes(job.status),
  );
  const activeJob = activeLocalSave || updateJobs.some((job) => isUpdateJobActive(job.status));
  const source: SaveSource = routeSource === "fanbox" ? "fanbox" : "pixiv";
  const profile = SAVE_SOURCES[source];
  const draft = useSyncExternalStore(subscribeSaveDraft, () => readSaveDraft(source));
  const { items, lastAnalysisKey, unconfirmedJob } = draft;
  const initialUrl =
    requestedUrl ||
    draft.browserUrl ||
    getProvider(source).homeUrl ||
    "https://www.pixiv.net/";
  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const [address, setAddress] = useState(initialUrl);
  const setItems = useCallback((value: SetStateAction<SidebarItem[]>) => {
    updateSaveDraft(source, (current) => ({
      ...current,
      items: typeof value === "function" ? value(current.items) : value,
    }));
  }, [source]);
  const [analyzing, setAnalyzing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checkingSaveResult, setCheckingSaveResult] = useState(false);
  // 中止は押した瞬間に見えなければならない。取り消しが実際に効くのは次の
  // 待ちの切れ目なので、その間ボタンが何も言わないと押せていないと読まれる。
  const [canceling, setCanceling] = useState(false);
  const [progress, setProgress] = useState<{
    current: number;
    total: number;
    text: string;
  } | null>(null);
  // 一覧がどのページのものかは、URLではなく「相手」で覚える。
  const [authConnected, setAuthConnected] = useState<boolean | null>(null);
  const [candidateWidth, setCandidateWidth] = useLocalStorage({
    key: "piep.save-candidate-width",
    defaultValue: 360,
  });
  const [candidateCollapsed, setCandidateCollapsed] = useState(false);
  const [listReadSettings, setListReadSettings] = useLocalStorage({
    key: "piep.save-list-read",
    defaultValue: DEFAULT_LIST_READ_OPTIONS,
  });
  const [listProgress, setListProgress] = useState<{ page: number; pages: number; works: number } | null>(null);
  const [followedUsers, setFollowedUsers] = useState<PageRows<FollowedUserRow> & { key: string }>({ key: "", items: [], pageOrder: new Map() });
  const [addingToWatch, setAddingToWatch] = useState(false);
  const [listOptionsOpen, setListOptionsOpen] = useState(false);
  // While the large window is open the in-app pane hands its job over to it:
  // two live sessions on the same provider would fight over the login state,
  // and the native child WebView would still paint over the app.
  const [detached, setDetached] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const browserViewportRef = useRef<HTMLDivElement>(null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const addressFocusedRef = useRef(false);
  const acceleratorHandlerRef = useRef<
    (payload: BrowserAcceleratorEvent) => void
  >(() => undefined);
  const saveOperationRef = useRef<OperationController | null>(null);
  const saveJobIdRef = useRef<string | null>(null);
  // 保存中かどうかは、描画の外からも即座に読めなければならない - 終了ガードと
  // 再入の防止が、どちらも state の反映を待てないため。
  const savingRef = useRef(false);
  // 終了ガードの解除。**保存が終わったときに呼ぶ**もので、画面を離れたときでは
  // ない。保存は画面より長生きするので、寿命は保存に合わせる。
  const closeGuardRef = useRef<(() => void) | null>(null);
  // 取得も同じ。Ctrl+S と取得ボタンが同じ瞬間に入ると、state の反映を待たずに
  // もう一周始まり、同じ知らせが二度出る。
  const analyzingRef = useRef(false);
  const analysisRunRef = useRef<{ cancelled: boolean } | null>(null);
  // 実行ごとに中止を覚える。別の取得元の開始で古い実行を復活させない。
  useEffect(() => {
    return () => {
      if (analysisRunRef.current) analysisRunRef.current.cancelled = true;
      analysisRunRef.current = null;
      analyzingRef.current = false;
    };
  }, [source]);
  useEffect(() => {
    setAnalyzing(false);
    setListProgress(null);
  }, [source]);
  const executeRef = useRef<() => void>(() => undefined);

  useEmbeddedBrowserOverlay(browserViewportRef, runtime && !detached);

  // 一行ごとの押し先。**毎回作り直さない。**
  //
  // ここで新しい関数を作ると、行に渡す props が毎回変わってメモ化が素通しに
  // なる。保存中は1件ごとに `items` を組み直すので、素通しのままだと全行が
  // そのたびに描き直される。
  const toggleCandidate = useCallback((id: string) => {
    setItems((rows) =>
      rows.map((row) =>
        row.id === id && row.status !== "held"
          ? { ...row, selected: !row.selected }
          : row,
      ),
    );
  }, [setItems]);

  // A page is only worth remembering once, and only the most recent handful are
  // worth offering back.
  const rememberVisit = useCallback((url: string) => {
    if (!url || url === "about:blank") return;
    setHistory((current) => {
      // 2.5秒ごとの見回りがここを通る。同じ場所に居るあいだも毎回新しい配列を
      // 返していたので、URL が1文字も動いていないのに画面が作り直されていた。
      if (current[0] === url) return current;
      return [url, ...current.filter((item) => item !== url)].slice(0, 24);
    });
  }, []);

  const readBounds = useCallback(() => {
    const element = browserViewportRef.current;
    if (!runtime || !element) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width < 100 || rect.height < 100) return null;
    return {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }, [runtime]);

  const positionBrowser = useCallback(
    async (url: string) => {
      const bounds = readBounds();
      if (!bounds) return;
      await openEmbeddedBrowser(url, bounds);
      // Let the reconciler re-apply, since creation may land after another pass.
      appliedBoundsRef.current = "";
    },
    [readBounds],
  );

  // Resizing must never pass a URL: the tracked URL lags behind in-page (SPA)
  // navigation, so reusing the open path here would yank the user back to a
  // stale page mid-drag.
  //
  // This is a reconciliation, not an event handler. The native view drifts out
  // of step with its placeholder for more reasons than can be caught one by one
  // - the view being created after a layout pass, an observer callback landing
  // before it exists, a scale change - and once it drifts nothing puts it back.
  // Comparing against the last applied rectangle makes every call cheap enough
  // to also run on a timer, so any drift corrects itself.
  const appliedBoundsRef = useRef<string>("");
  const initializedSourceRef = useRef<SaveSource | null>(null);
  // WebView creation is not cancellable once it has crossed IPC. Serialize
  // provider initializations so a slow, stale open can never finish after the
  // current provider and take the pane back to the wrong site.
  const browserInitQueueRef = useRef<Promise<void>>(Promise.resolve());
  const detachedRef = useRef(detached);
  detachedRef.current = detached;
  // Which provider currently owns the large browser. This is separate from
  // the route source during a provider handover, when the route has changed
  // but the replacement large window is still being created.
  const detachedSourceRef = useRef<SaveSource | null>(null);
  const currentUrlRef = useRef(currentUrl);
  currentUrlRef.current = currentUrl;
  const syncBrowserBounds = useCallback(() => {
    if (detachedRef.current) return;
    const bounds = readBounds();
    if (!bounds) return;
    const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
    if (key === appliedBoundsRef.current) return;
    appliedBoundsRef.current = key;
    setEmbeddedBrowserBounds(bounds)
      .then((applied) => {
        if (!applied) appliedBoundsRef.current = "";
      })
      .catch(() => {
        appliedBoundsRef.current = "";
      });
  }, [readBounds]);

  const readRequestedList = useEffectEvent((url: string) => {
    void analyze(url, true);
  });
  useEffect(() => {
    let cancelled = false;
    const home = requestedUrl || readSaveDraft(source).browserUrl ||
      getProvider(source).homeUrl || "https://www.pixiv.net/";
    setCurrentUrl(home);
    setAddress(home);
    if (runtime) {
      const sourceChanged = initializedSourceRef.current !== source;
      initializedSourceRef.current = source;
      const initialize = async () => {
        // Tear down the previous provider only after guarded navigation has
        // committed. Destroying it in switchSource leaves this page with a
        // dead WebView when the user chooses to keep unsaved work.
        if (sourceChanged)
          await destroyEmbeddedBrowser().catch(() => undefined);
        if (cancelled) return;
        const connection = await getConnectionStatus();
        if (cancelled) return;
        setAuthConnected(Boolean(connection[source]));
        // **大きいウィンドウは、この画面より長生きする。**
        // 切り離したまま別の画面へ行くと、片付けで閉じるのは埋め込みだけで、
        // 大きいウィンドウはそのまま残る。切り離していたという記憶は
        // 画面と一緒に消えるので、戻ってきたときに埋め込みも開き、**同じ
        // サイトが二つの窓に出ていた**。残っているなら、その状態を引き継ぐ。
        const otherSource: SaveSource = source === "pixiv" ? "fanbox" : "pixiv";
        const [standing, otherStanding] = await Promise.all([
          getStandaloneBrowserUrl(source).catch(() => null),
          getStandaloneBrowserUrl(otherSource).catch(() => null),
        ]);
        if (cancelled) return;
        if (standing) {
          // 「アプリ内で開く」はこの query に行き先を載せて Save 画面へ来る。
          // 大きいウィンドウを引き継ぐだけでは、その行き先を捨てて以前のページを
          // 表示し続けてしまう。いま表示を担っている大きいウィンドウへ渡す。
          let adoptedUrl = standing;
          if (requestedUrl && requestedUrl !== standing) {
            await openStandaloneBrowser(requestedUrl, { source });
            adoptedUrl = requestedUrl;
          }
          if (cancelled) return;
          detachedRef.current = true;
          detachedSourceRef.current = source;
          setDetached(true);
          setCurrentUrl(adoptedUrl);
          setAddress(adoptedUrl);
          rememberVisit(adoptedUrl);
          // A detached page must have a single renderer. This also clears an
          // embedded view left behind by an interrupted previous mount.
          await destroyEmbeddedBrowser().catch(() => undefined);
          // Older builds allowed one large window per provider to remain on
          // screen. Collapse that stale state back to the single workspace.
          if (otherStanding)
            await closeStandaloneBrowser(otherSource).catch(() => undefined);
          return;
        }
        const previousDetachedSource =
          detachedSourceRef.current && detachedSourceRef.current !== source
            ? detachedSourceRef.current
            : otherStanding
              ? otherSource
              : null;
        if (previousDetachedSource) {
          await openStandaloneBrowser(home, { source });
          // Opening a native WebView cannot be cancelled. If another switch
          // overtook this one, remove the stale window before its successor.
          if (cancelled) {
            await closeStandaloneBrowser(source).catch(() => undefined);
            return;
          }
          detachedRef.current = true;
          detachedSourceRef.current = source;
          setDetached(true);
          setCurrentUrl(home);
          setAddress(home);
          rememberVisit(home);
          await destroyEmbeddedBrowser().catch(() => undefined);
          await closeStandaloneBrowser(previousDetachedSource).catch(
            () => undefined,
          );
          return;
        }
        detachedRef.current = false;
        detachedSourceRef.current = null;
        setDetached(false);
        await positionBrowser(home);
        // `openEmbeddedBrowser` itself cannot be cancelled. If this task became
        // stale while IPC was in flight, tear down its late result before the
        // serialized current-provider task proceeds.
        if (cancelled) await destroyEmbeddedBrowser().catch(() => undefined);
      };
      const queued = browserInitQueueRef.current.then(async () => {
        if (cancelled) return;
        const readAfterOpening = consumeListRead(source);
        await initialize();
        // 今回の読み取り依頼は、開く窓が決まってから実行する。
        if (!cancelled && readAfterOpening) readRequestedList(home);
      });
      browserInitQueueRef.current = queued.catch(() => undefined);
      queued.catch((error) => {
        if (cancelled) return;
        setAuthConnected(false);
        notifications.show({
          color: "red",
          title: "内蔵ブラウザを開けません",
          message: errorMessage(error),
        });
      });
    } else {
      setAuthConnected(false);
    }
    return () => {
      cancelled = true;
      const browserUrl = currentUrlRef.current;
      updateSaveDraft(source, (current) => current.browserUrl === browserUrl
        ? current : { ...current, browserUrl });
    };
  }, [positionBrowser, rememberVisit, requestedUrl, runtime, source]);
  useEffect(() => {
    if (!runtime) return;
    const element = browserViewportRef.current;
    if (!element) return;
    // Bounds updates are coalesced to one per frame; a drag-resize otherwise
    // fires an IPC call for every intermediate pixel.
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(syncBrowserBounds);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    // The whole save layout matters, not just the viewport box: collapsing the
    // candidate pane or dragging the splitter moves the browser pane too.
    if (layoutRef.current) observer.observe(layoutRef.current);
    window.addEventListener("resize", schedule);
    // Backstop for anything the observers miss; a no-op unless the rectangle
    // actually moved.
    const reconcile = window.setInterval(syncBrowserBounds, 700);
    // The address field is only refreshed while the user is not editing it,
    // otherwise a background URL refresh wipes what they are typing.
    const applyUrl = (url: string) => {
      setCurrentUrl(url);
      rememberVisit(url);
      if (!addressFocusedRef.current) setAddress(url);
    };
    const dispose = subscribeTauriEvent<string>("url-changed", (event) =>
      applyUrl(event.payload),
    );
    const disposeAccelerator = subscribeTauriEvent<BrowserAcceleratorEvent>(
      "browser-accelerator",
      (event) => acceleratorHandlerRef.current(event.payload),
    );
    // Tracking the large window's page live is what lets the candidate sidebar
    // work against it: "候補を取得" reads the same currentUrl either way.
    const disposeStandaloneUrl = subscribeTauriEvent<StandaloneBrowserUrlEvent>(
      "standalone-browser-url-changed",
      (event) => {
        if (event.payload.source !== source) return;
        applyUrl(event.payload.url);
      },
    );
    const disposeStandaloneClosed =
      subscribeTauriEvent<StandaloneBrowserClosedEvent>(
        "standalone-browser-closed",
        (event) => {
          if (event.payload.source !== source) return;
          if (detachedSourceRef.current !== event.payload.source) return;
          reattachRef.current(event.payload.url);
        },
      );
    // In-page navigation cannot reach us as an event: this WebView loads a
    // remote origin, so Tauri's IPC is deliberately not injected into it.
    // One low-rate read covers both URL sync and the missed-close fallback;
    // a second 700ms watchdog used to duplicate native IPC while detached.
    const poll = window.setInterval(() => {
      const read = detachedRef.current
        ? getStandaloneBrowserUrl(source)
        : getEmbeddedBrowserUrl();
      read
        .then((url) => {
          if (url) {
            applyUrl(url);
          } else if (
            detachedRef.current &&
            detachedSourceRef.current === source
          ) {
            reattachRef.current();
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      window.clearInterval(poll);
      window.clearInterval(reconcile);
      appliedBoundsRef.current = "";
      dispose();
      disposeAccelerator();
      disposeStandaloneUrl();
      disposeStandaloneClosed();
      // A hidden WebView keeps its renderer, decoded images and GPU surfaces.
      // Leaving the workspace is a durable boundary; recreate it on return.
      destroyEmbeddedBrowser().catch(() => undefined);
    };
  }, [rememberVisit, runtime, source, syncBrowserBounds]);
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (saving) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [saving]);
  // Closing the desktop window mid-download would abandon the batch silently.
  // 移動のほうは止めない - この画面を離れても保存は走り続け、進行状況も中止も
  // アクティビティに残る。閉じるときだけは本当に消えるので、そこでは訊く。
  // ガードはここでは外さない。以前はこの後片付けで解除していたが、保存は画面を
  // 離れても走り続ける設計なので、**守るべきものが残っているのに守りだけが消え**
  // ていた。保存中にライブラリへ移ってウィンドウを閉じると、何も訊かれずに終了し、
  // 走っていた保存が消える。登録と解除は execute の開始と finally に置いてある。
  useEffect(
    () => () => {
      // 黙って居なくなると、止まったのか続いているのか分からない。
      if (savingRef.current) {
        notifications.show({
          color: "piep",
          title: "保存はこのまま続きます",
          message: "進行状況と中止は、左下のアクティビティから操作できます",
        });
      }
    },
    [],
  );

  const selectedCount = items.filter((item) => item.selected && item.status !== "held").length;
  // 保存ボタンが名乗る件数は、実際に取りに行く件数と同じでなければならない。
  // 済んだものは対象から外れるので、失敗が混じったあとは選択数と食い違う。
  const pendingCount = items.filter(isPendingSave).length;
  const retryCount = items.filter(
    (item) => isPendingSave(item) && item.status === "failed",
  ).length;
  const saveActionDisabled = !runtime || (!pendingCount && !unconfirmedJob) || activeJob || analyzing || checkingSaveResult;
  const saveActionLabel = activeJob && !saving
    ? "保存・更新の処理中です"
    : checkingSaveResult
    ? "前回の結果を確認しています"
    : unconfirmedJob
    ? pendingCount ? "前回の結果を確認して保存" : "前回の保存結果を確認"
    : !pendingCount
    ? selectedCount
      ? "選択したものは保存済みです"
      : items.some((item) => item.status === "held") &&
          items.every((item) => ["held", "success", "skipped"].includes(item.status ?? ""))
        ? "保留は「新作・改稿」の画面で確かめ直せます"
        : "保存する項目を選択"
    : retryCount === pendingCount
      ? `失敗した${pendingCount}件をやり直す`
      : `${pendingCount}件をライブラリに保存`;
  // 取得元の外の作品のページは、この取得元では扱わない。pixiv の画面で FANBOX の
  // 投稿を開いても、FANBOX の候補を pixiv の下書きへ入れない。
  const describedKind = describeDownloadTarget(currentUrl).kind;
  const targetKind = profile.targets[describedKind] ? describedKind : "unsupported";
  // 検索結果やブックマークは URL から全件を取れない。開いている画面から読む。
  const canReadPage = pageListSource(currentUrl) === source;
  const canAnalyze = targetKind !== "unsupported" || canReadPage;
  const canReadNextPages = canReadPage && nextPagedListUrl(currentUrl) !== null;
  const readsFollowing = followingListSource(currentUrl) === source;
  const followedRows = readsFollowing && followedUsers.key === downloadTargetKey(currentUrl) ? followedUsers.items : [];
  const listRead = normalizeListReadOptions(listReadSettings);
  // 古いのは一覧のほう。一覧が無いうちは、古くなりようがない。
  const analyzeLabel = readsFollowing ? (canReadNextPages && listRead.pages > 1 ? `${listRead.pages}ページの${profile.followingAction}` : profile.followingAction) : canReadNextPages && listRead.pages > 1 ? `${listRead.pages}ページ読み取る` : canReadPage ? "このページから読み取る" : lastAnalysisKey && lastAnalysisKey !== downloadTargetKey(currentUrl) ? "候補を再取得" : "候補を取得";
  const analysisStale =
    items.length > 0 &&
    Boolean(lastAnalysisKey) &&
    lastAnalysisKey !== downloadTargetKey(currentUrl);
  const navigateBrowser = async (url: string) => {
    const normalized = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    setCurrentUrl(normalized);
    setAddress(normalized);
    if (!runtime) return;
    // The address bar always drives whichever browser currently holds the
    // session, so it keeps working after the handover.
    if (detachedRef.current) {
      await openStandaloneBrowser(normalized, { source }).catch(
        (error) =>
          notifications.show({
            color: "red",
            title: "大きいウィンドウを操作できません",
            message: errorMessage(error),
          }),
      );
      return;
    }
    try {
      await navigateEmbeddedBrowser(normalized);
    } catch {
      await positionBrowser(normalized);
    }
  };
  const addFollowedUsersToWatch = async () => {
    const rows = followedUsers.items.filter((row) => row.selected && !row.watched);
    if (!rows.length || addingToWatch) return;
    setAddingToWatch(true);
    const added = new Set<string>();
    try {
      for (const row of rows) {
        await upsertUpdateTarget({ targetType: "author", source, sourceKey: row.userId, displayName: row.name, enabled: true, metadataJson: null });
        added.add(row.userId);
      }
      notifications.show({ color: "green", title: `${added.size}人を監視に追加しました`, message: "「新作・改稿」の確認に入ります" });
    } catch (error) {
      notifications.show({ color: "red", title: `${added.size} / ${rows.length}人まで追加しました`, message: errorMessage(error) });
    } finally {
      setFollowedUsers((current) => ({ ...current, items: current.items.map((row) => added.has(row.userId) ? { ...row, watched: true, selected: false } : row) }));
      queryClient.invalidateQueries({ queryKey: ["update-targets"] });
      setAddingToWatch(false);
    }
  };
  const switchSource = async (next: string) => {
    if (next === source) return;
    navigate(`/save/${next}`);
  };
  const openSourceInWindow = async () => {
    try {
      if (!runtime) {
        window.open(currentUrl, "_blank", "noopener,noreferrer");
        return;
      }
      const reused = await openStandaloneBrowser(currentUrl, {
        source,
      });
      // The standalone window owns the live page now. Keeping an additional
      // hidden renderer doubles the expensive part of the browser workspace.
      detachedRef.current = true;
      detachedSourceRef.current = source;
      setDetached(true);
      await destroyEmbeddedBrowser().catch(() => undefined);
      notifications.show({
        color: "piep",
        title: reused
          ? "大きいウィンドウへ切り替えました"
          : "大きいウィンドウで開きました",
        message:
          "右の保存候補はそのまま使えます。ウィンドウを閉じるとアプリ内に戻ります。",
      });
    } catch (error) {
      notifications.show({
        color: "red",
        title: "大きいウィンドウを開けません",
        message: errorMessage(error),
      });
    }
  };

  /** Brings the page the large window ended on back into the in-app pane. */
  const reattachBrowser = useCallback(
    async (url: string) => {
      // The close event and the watchdog below can both fire for one closure.
      if (!detachedRef.current) return;
      detachedRef.current = false;
      detachedSourceRef.current = null;
      setDetached(false);
      if (!runtime) return;
      appliedBoundsRef.current = "";
      // Detaching deliberately destroys the child renderer, so attempting a
      // navigate first is a guaranteed failed IPC round-trip. Recreate it
      // directly at the page the large window was showing.
      await positionBrowser(url).catch(() => undefined);
      await setEmbeddedBrowserVisible(true).catch(() => undefined);
      syncBrowserBounds();
    },
    [positionBrowser, runtime, syncBrowserBounds],
  );

  const returnToApp = async () => {
    const url = currentUrl;
    await closeStandaloneBrowser(source).catch(() => undefined);
    await reattachBrowser(url);
  };
  // The listener is installed once, so it reaches the current reattach through
  // a ref rather than re-subscribing on every URL change.
  const reattachRef = useRef<(url?: string | null) => void>(() => undefined);
  reattachRef.current = (url) => {
    void reattachBrowser(url || currentUrlRef.current);
  };

  // 開いたままの大きいウィンドウを引き継ぐ判断は、**埋め込みを作る前**の
  // 初期化で行う（この上の `useEffect`）。ここにも同じ判断を置いていたころ、
  // 作る側（`openEmbeddedBrowser` は作ると同時に表示する）と隠す側が競争し、
  // 順番が入れ替わると**同じサイトが二つの窓に出た**。判断はひとつの場所で。
  const pasteUrl = async () => {
    try {
      const value = (await navigator.clipboard.readText()).trim();
      if (!value) return;
      setAddress(value);
      await navigateBrowser(value);
    } catch (error) {
      notifications.show({
        color: "red",
        title: "クリップボードを読めません",
        message: errorMessage(error),
      });
    }
  };
  const startCandidateResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = candidateWidth;
    // Cap against the pane's own row so the candidate column can never be
    // pushed past the edge of the clipped, unscrollable save page.
    const available = layoutRef.current?.clientWidth ?? window.innerWidth;
    const maxWidth = Math.max(260, Math.round(available * 0.55));
    const move = (moveEvent: PointerEvent) =>
      setCandidateWidth(
        Math.round(
          Math.max(
            260,
            Math.min(maxWidth, startWidth + startX - moveEvent.clientX),
          ),
        ),
      );
    const stop = () => {
      handle.releasePointerCapture?.(event.pointerId);
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", stop);
      handle.removeEventListener("pointercancel", stop);
      document.body.style.removeProperty("user-select");
    };
    document.body.style.userSelect = "none";
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop, { once: true });
    handle.addEventListener("pointercancel", stop, { once: true });
  };
  const resizeCandidateWithKeyboard = (
    event: React.KeyboardEvent<HTMLDivElement>,
  ) => {
    const available = layoutRef.current?.clientWidth ?? window.innerWidth;
    const maxWidth = Math.max(260, Math.round(available * 0.55));
    let next: number | null = null;
    if (event.key === "ArrowLeft") next = candidateWidth + 24;
    if (event.key === "ArrowRight") next = candidateWidth - 24;
    if (event.key === "Home") next = 260;
    if (event.key === "End") next = maxWidth;
    if (next === null) return;
    event.preventDefault();
    setCandidateWidth(Math.round(Math.max(260, Math.min(maxWidth, next))));
  };
  const analyze = async (analysisUrl = currentUrl, opened = false) => {
    if (!runtime)
      return notifications.show({
        color: "piep",
        message: "候補の取得はデスクトップアプリで使えます",
      });
    const described = describeDownloadTarget(analysisUrl);
    const fetcher = profile.targets[described.kind];
    const target = fetcher ? described.kind : "unsupported";
    const readsPage = target === "unsupported" && pageListSource(analysisUrl) === source;
    // 一覧の読み取りは開いている画面を読むだけなので、取得用の接続を使わない。
    if (!authConnected && !readsPage)
      return notifications.show({
        color: "yellow",
        title: `${getProvider(source).label}に接続してください`,
        message: "設定画面からログインすると候補を取得できます",
      });
    if (target === "unsupported" && !readsPage)
      return notifications.show({
        color: "yellow",
        title: "対応ページではありません",
        message: "作品、シリーズ、作者、一覧のページを開いてください",
      });
    // 同じ取得が二重に走れば、同じ知らせも二度出る。
    if (analyzingRef.current) return;
    const analysisRevision = beginSaveDraftAnalysis(source);
    const run = { cancelled: false };
    analysisRunRef.current = run;
    const isCurrent = () => !run.cancelled && analysisRunRef.current === run && isLatestSaveDraftAnalysis(source, analysisRevision);
    analyzingRef.current = true;
    setAnalyzing(true);
    setProgress(null);
    try {
      if (readsPage) {
        const { pageType, person } = profile;
        const browser = detachedRef.current ? "standalone" : "embedded";
        const options = nextPagedListUrl(analysisUrl) ? listRead : { ...listRead, pages: 1 };
        const readsUsers = followingListSource(analysisUrl) === source;
        const result = await readListPages(options, {
          read: readsUsers
            ? async () => {
                const page = await readBrowserPageUserCandidates(browser, source);
                return { url: page.url, truncated: page.truncated, works: page.users.map((user) => ({ sourceId: user.userId, title: user.name, author: "", saved: user.watched })) };
              }
            : () => readBrowserPageWorkCandidates(browser, source),
          currentUrl: async () => (await (browser === "standalone" ? getStandaloneBrowserUrl(source) : getEmbeddedBrowserUrl())) ?? "",
          navigate: navigateBrowser,
          wait: (milliseconds) => new Promise((resolve) => window.setTimeout(resolve, milliseconds)),
          cancelled: () => !isCurrent(),
          onPage: (page, pagesRead, total) => {
            if (!isCurrent()) return;
            const key = downloadTargetKey(page.url);
            const pageNumber = listPageNumber(page.url);
            if (options.pages > 1) setListProgress({ page: pagesRead, pages: options.pages, works: total });
            if (readsUsers) {
              const incoming = page.works.map((work) => ({ userId: work.sourceId, name: work.title, watched: work.saved, selected: !work.saved }));
              setFollowedUsers((current) => ({
                key,
                ...mergeFollowedUsers(current.key === key ? current : undefined, incoming, pageNumber),
              }));
              return;
            }
            const incoming = pageWorkItems(source, page.works);
            updateSaveDraft(source, (current) => ({
              ...current,
              ...mergePageWorkItems(current.downloadType === pageType && current.lastAnalysisKey === key ? current : undefined, incoming, pageNumber),
              downloadType: pageType,
              analysisTargetId: null,
              lastAnalysisKey: key,
            }));
          },
        }, opened);
        if (!isCurrent()) return;
        if (!result.pagesRead && result.stop === "moved") {
          notifications.show({
            color: "yellow",
            title: "一覧を開けませんでした",
            message: "内蔵ブラウザでログインしているか確かめてください",
          });
          return;
        }
        if (!result.pagesRead) {
          notifications.show({
            color: "yellow",
            title: `${readsUsers ? person : "作品"}が見つかりません`,
            message: result.truncated
              ? listReadStopMessage(result.stop, options.pages, true, readsUsers ? person : null)
              : "一覧が表示されてから、もう一度読み取ってください",
          });
          return;
        }
        const unit = readsUsers ? "人" : "件";
        notifications.show({
          color: "green",
          title: `${result.pagesRead > 1 ? `${result.pagesRead}ページ` : "このページ"}から${result.total}${unit}を読み取りました`,
          message: `${result.saved ? `${result.saved}${unit}は${readsUsers ? "監視に登録済み" : "保存済み"}です。` : ""}${listReadStopMessage(result.stop, options.pages, result.truncated, readsUsers ? person : null)}`,
        });
        return;
      }
      if (!fetcher || target === "unsupported") return;
      const { items: next, truncated } = await fetcher.fetch(described.id, analysisUrl);
      if (!isCurrent()) return;
      updateSaveDraft(source, (current) => ({
        ...current,
        items: next,
        pageOrder: new Map(),
        downloadType: target,
        analysisTargetId: described.id,
        lastAnalysisKey: downloadTargetKey(analysisUrl),
      }));
      notifications.show({
        color: truncated ? "yellow" : "green",
        title: `${next.length}件の候補を取得しました`,
        message: truncated ? "件数の上限で候補の取得を打ち切りました。" : "保存する項目を確認してください",
      });
    } catch (error) {
      if (isCurrent()) notifications.show({
        color: "red",
        title: "候補を取得できません",
        message: errorMessage(error),
      });
    } finally {
      if (analysisRunRef.current === run) {
        analysisRunRef.current = null;
        analyzingRef.current = false;
        setAnalyzing(false);
        setListProgress(null);
      }
    }
  };
  acceleratorHandlerRef.current = (payload) => {
    // A detached browser is provider-scoped. The embedded view belongs to the
    // currently mounted Save page even when it temporarily visits a neutral
    // domain, so do not discard its close/save shortcut based on URL inference.
    if (payload.browser === "standalone" && payload.source !== source) return;
    if (payload.action === "close") {
      if (payload.browser === "embedded") navigate("/library");
      return;
    }
    if (payload.action === "save") {
      void (async () => {
        setCurrentUrl(payload.url);
        setAddress(payload.url);
        rememberVisit(payload.url);
        // The hidden in-app view is no longer dragged along: the candidate
        // sidebar reads the same URL either browser reports, so pulling the
        // background view to that page only cost a second page load.
        await analyze(payload.url);
      })();
    }
  };
  // ジョブの様子を、行と進捗に写し取る。**保存はこの関数の中では起きない** -
  // 走っているのは Rust の中で、ここはそれを覗いているだけ。だからこの画面を
  // 離れても、描画側が落ちても、保存は最後まで進む。
  const followSaveJob = async (
    run: SaveJobRun,
    itemSource: SaveSource,
    operation: OperationController,
    total: number,
  ) => {
    let forwardedLogId = 0;
    const applyItemState = (state: UpdateJobItemState) => {
      if (state.source !== itemSource || !state.sourceId || !run.itemIds.has(state.sourceId)) return;
      updateSaveDraft(itemSource, (draft) => draft.unconfirmedJob !== run ? draft : {
        ...draft,
        items: draft.items.map((row) => row.id === state.sourceId ? applyJobItemState(row, state, "progress") : row),
      });
    };
    let lastProgressAt = 0;
    let lastProgressDone = -1;
    const applySnapshot = (snapshot: UpdateJobSnapshot) => {
      const done = Math.min(snapshot.processed, total);
      const now = Date.now();
      const terminal = !isUpdateJobActive(snapshot.status);
      // Keep the progress indicator responsive without forcing a React render
      // and an operation-history write for every worker event.
      if (!terminal && done === lastProgressDone && now - lastProgressAt < 250)
        return;
      // At most four visual/history updates per second, with a count-based
      // fallback so a slow worker still reports meaningful progress. This
      // keeps both React rendering and localStorage writes bounded for fast
      // 200–800 item saves.
      if (
        !terminal &&
        done - lastProgressDone < 10 &&
        now - lastProgressAt < 250
      )
        return;
      lastProgressAt = now;
      lastProgressDone = done;
      setProgress({
        current: done,
        total,
        text: snapshot.activeLabel || `${done}/${total} 件を処理しました`,
      });
      operation.progress(
        done,
        total,
        snapshot.activeLabel || `${done}/${total} 件を処理しました`,
      );
      // ジョブのログはそのまま作業の記録へ流す。同じ行を二度出さないよう、
      // どこまで送ったかを覚えておく。
      const fresh = snapshot.logs
        .filter((log) => log.id > forwardedLogId)
        .sort((a, b) => a.id - b.id);
      for (const log of fresh) {
        operation.log(
          log.message,
          log.logType === "success" ? "info" : log.logType,
        );
        forwardedLogId = log.id;
      }
    };

    // One full read establishes the state if the worker progressed before the
    // delta listener was registered. Live events update one row at a time.
    await readSaveJobRows(itemSource, run, "progress").catch(() => undefined);
    const final = await waitForUpdateJob(
      run.jobId,
      (snapshot) => {
        if (isUpdateJobActive(snapshot.status)) applySnapshot(snapshot);
      },
      applyItemState,
    );
    applySnapshot(final);
    return final;
  };

  const execute = async () => {
    // 済んだものは対象から外す。再試行は「残りをもう一度」であって、
    // 保存できたものを取り直しに行くことではない - 監視中の作品は
    // 保存済みでも取り直す作りなので、素通しにすると本当に再取得される。
    const previousJob = readSaveDraft(source).unconfirmedJob;
    if ((!pendingCount && !previousJob) || !runtime || savingRef.current || activeJob || analyzingRef.current)
      return;
    if (!authConnected)
      return notifications.show({
        color: "yellow",
        title: `${getProvider(source).label}に接続してください`,
        message: "保存には、設定の「サービス接続」で取得用の接続が必要です",
      });
    // 下書きは取得元ごとに分かれているので、候補の取得元はこの画面の取得元である。
    const itemSource = source;
    if (previousJob) {
      savingRef.current = true;
      setCheckingSaveResult(true);
      try {
        const previous = await getUpdateJobCommand(previousJob.jobId);
        if (isUpdateJobActive(previous.status)) throw new Error("前回の保存が進行中です");
        if (!(await readSaveJobRows(itemSource, previousJob, "result"))) return;
      } catch (error) {
        notifications.show({ color: "yellow", title: SAVE_RESULT_UNCONFIRMED, message: errorMessage(error) });
        return;
      } finally {
        savingRef.current = false;
        setCheckingSaveResult(false);
      }
    }
    const current = readSaveDraft(itemSource);
    const selected = current.items.filter(isPendingSave);
    if (!current.downloadType || !selected.length || analyzingRef.current) return;
    const operation = startOperation({
      kind: "save",
      label: `${selected.length}件をライブラリに保存`,
      // 一覧の出どころは、いま開いているページではなく取ってきたページ。
      detail: saveHistoryDetail(itemSource, current.downloadType, current.analysisTargetId),
      total: selected.length,
      // 中止はジョブへ伝える。押されたことは画面にも即座に出す - 実際に
      // 止まるのは次の切れ目だが、返事はここで返す。
      onCancel: async () => {
        setCanceling(true);
        const jobId = saveJobIdRef.current;
        if (!jobId) return;
        try {
          await cancelUpdateJobCommand(jobId);
        } catch (error) {
          // 握りつぶしていた。中止が届かなかったのに「中止しています」の
          // ままボタンが沈み、保存はそのまま最後まで走って成功の報せが出る。
          // 押した人には、自分の中止がどこへ行ったのか分からない。
          setCanceling(false);
          throw error;
        }
      },
      // 再試行はいまの画面に対して走らせる。開始時の execute を捕まえたままだと、
      // その描画の items を見て、成功済みも含む古い一覧を回し直してしまう。
      onRetry: () => executeRef.current(),
    });
    saveOperationRef.current = operation;
    // state の反映を待たずに閉める。二連打や再試行が同じ瞬間に入ると、
    // setSaving の反映前にもう一周始まってしまう。
    savingRef.current = true;
    closeGuardRef.current?.();
    closeGuardRef.current = registerUnsavedGuard(
      () => savingRef.current,
      ["close"],
    );
    setSaving(true);
    setCanceling(false);
    setProgress({
      current: 0,
      total: selected.length,
      text: "保存の準備をしています",
    });
    try {
      const schedule = await loadSchedule();
      const snapshot = await startSaveJobCommand(
        selected.map((item) => saveJobWork(itemSource, item)),
        schedule.watchSaved ?? false,
      );
      saveJobIdRef.current = snapshot.jobId;
      const run = { jobId: snapshot.jobId, itemIds: new Set(selected.map((item) => item.id)) };
      // 新しいジョブが受け付けた行だけを待機に戻し、前回のエラーを消す。
      updateSaveDraft(itemSource, (draft) => ({
        ...draft,
        unconfirmedJob: run,
        items: draft.items.map((row) => run.itemIds.has(row.id)
          ? { ...row, status: "pending", shelfSkipped: undefined, error: undefined }
          : row),
      }));
      operation.linkExternalJob(snapshot.jobId);
      if (operation.isCancelRequested()) {
        await cancelUpdateJobCommand(snapshot.jobId).catch(() => undefined);
      }
      const final = await followSaveJob(
        run,
        itemSource,
        operation,
        selected.length,
      );
      let resultUnconfirmed = false;
      try {
        // 進捗の購読を終えてから、イベントで拾えなかった行と中断時に待機へ戻った行を取得する。
        await readSaveJobRows(itemSource, run, "result");
      } catch (error) {
        resultUnconfirmed = true;
        operation.log(`${SAVE_RESULT_UNCONFIRMED}（${errorMessage(error)}）`, "warn");
      }
      queryClient.invalidateQueries({ queryKey: ["library"] });
      queryClient.invalidateQueries({ queryKey: ["entity"] });
      invalidateWorkSetViews(queryClient);
      const { outcome, tally, failed, held, partial } = summarizeSaveJob(final);
      let color: string;
      let title: string;
      let message = tally;
      if (outcome === "canceled") {
        operation.cancel(`${tally} の時点で中止しました`);
        color = "gray";
        title = "保存を中止しました";
      } else if (outcome === "paused") {
        operation.pause(
          `${tally}（${final.activeLabel || "中断しました"}）`,
        );
        color = "yellow";
        title = "保存を中断しました";
        message = `${tally} · 新作・改稿の画面から再開できます`;
      } else if (outcome === "failed") {
        color = partial ? "yellow" : "red";
        title = partial ? "保存が一部失敗しました" : "保存できませんでした";
        operation.fail(`${final.activeLabel || title}（${tally}）`);
      } else {
        operation.complete(tally);
        color = failed || held ? "yellow" : "green";
        title = failed ? "保存が完了しました（一部失敗）" : held ? "保存が完了しました（保留あり）" : "保存が完了しました";
      }
      notifications.show(resultUnconfirmed ? {
        color: "yellow",
        title: SAVE_RESULT_UNCONFIRMED,
        message: `${title}（${message}）。次の保存の前に結果を照合します。`,
      } : { color, title, message });
    } catch (error) {
      operation.fail(error);
      // 見失っただけで、保存そのものは保存側で走り続けている。ここで棚の
      // 取り置きを捨てないと、実際には増えているのに古い一覧を出したまま
      // 「失敗しました」と言うことになる。
      queryClient.invalidateQueries({ queryKey: ["library"] });
      queryClient.invalidateQueries({ queryKey: ["entity"] });
      invalidateWorkSetViews(queryClient);
      notifications.show({
        color: "red",
        title: "保存処理を完了できません",
        message: errorMessage(error),
      });
    } finally {
      saveJobIdRef.current = null;
      saveOperationRef.current = null;
      savingRef.current = false;
      closeGuardRef.current?.();
      closeGuardRef.current = null;
      setSaving(false);
      setCanceling(false);
      setProgress(null);
    }
  };
  // 最新の execute を再試行へ届けるための一段。render ごとに差し替わる。
  executeRef.current = execute;

  return (
    <div className="save-page">
      <div className="save-page__header">
        <Group justify="space-between" h="100%" px="md" wrap="nowrap">
          <Group gap="md" wrap="nowrap">
            <Title order={1} fz="h2">
              Webから保存
            </Title>
            <SegmentedControl
              aria-label="保存元サービス"
              value={source}
              onChange={switchSource}
              data={SAVE_SOURCE_ORDER.map((value) => ({
                value,
                label: (
                  <Group gap={6} wrap="nowrap">
                    <ProviderMark provider={value} compact />
                    <Text size="xs" fw={700}>
                      {getProvider(value).label}
                    </Text>
                  </Group>
                ),
              }))}
            />
          </Group>
          <Group gap="xs">
            <Badge
              color={authConnected ? "green" : "gray"}
              variant="light"
              leftSection={<span className="status-dot" />}
            >
              {authConnected ? "取得用接続済み" : "取得用未接続"}
            </Badge>
            <Button
              variant="subtle"
              size="xs"
              onClick={() => navigate("/settings")}
            >
              接続設定
            </Button>
          </Group>
        </Group>
      </div>
      <div
        ref={layoutRef}
        className="save-layout"
        data-candidate-collapsed={candidateCollapsed || undefined}
        style={
          {
            "--piep-candidate-width": `${candidateWidth}px`,
          } as React.CSSProperties
        }
      >
        <section className="browser-pane">
          <div className="browser-toolbar">
            <Group gap={4} wrap="nowrap">
              <Tooltip label="戻る">
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  aria-label="ブラウザで戻る"
                  disabled={!runtime || detached}
                  onClick={() => goBackEmbeddedBrowser()}
                >
                  <Icons.back size={IconSize.action} />
                </ActionIcon>
              </Tooltip>
              <Tooltip label="進む">
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  aria-label="ブラウザで進む"
                  disabled={!runtime || detached}
                  onClick={() => goForwardEmbeddedBrowser()}
                >
                  <Icons.forward size={IconSize.action} />
                </ActionIcon>
              </Tooltip>
              <Tooltip label="再読み込み">
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  aria-label="ページを再読み込み"
                  disabled={!runtime || detached}
                  onClick={() => reloadEmbeddedBrowser()}
                >
                  <Icons.retry size={IconSize.action} />
                </ActionIcon>
              </Tooltip>
              <Tooltip label="ホーム">
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  aria-label="サービスのホームを開く"
                  onClick={() => navigateBrowser(getProvider(source).homeUrl!)}
                >
                  <Icons.home size={IconSize.action} />
                </ActionIcon>
              </Tooltip>
              {history.length > 1 && (
                <Menu position="bottom-start" width={420} withinPortal>
                  <Menu.Target>
                    <Tooltip label="今回開いたページ">
                      <ActionIcon
                        variant="subtle"
                        color="gray"
                        aria-label="今回開いたページ"
                      >
                        <Icons.versionHistory size={IconSize.action} />
                      </ActionIcon>
                    </Tooltip>
                  </Menu.Target>
                  <Menu.Dropdown>
                    <Menu.Label>今回開いたページ</Menu.Label>
                    {history.map((url) => (
                      <Menu.Item key={url} onClick={() => navigateBrowser(url)}>
                        <Text size="xs" className="line-clamp-1">
                          {url}
                        </Text>
                      </Menu.Item>
                    ))}
                  </Menu.Dropdown>
                </Menu>
              )}
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  navigateBrowser(address);
                }}
                style={{ flex: 1 }}
              >
                <TextInput
                  value={address}
                  onChange={(event) => setAddress(event.currentTarget.value)}
                  onFocus={() => {
                    addressFocusedRef.current = true;
                  }}
                  onBlur={() => {
                    addressFocusedRef.current = false;
                  }}
                  leftSection={
                    <Icons.secureConnection size={IconSize.inline} />
                  }
                  rightSection={
                    <Group gap={0} wrap="nowrap">
                      <Tooltip label="クリップボードのURLを開く">
                        <ActionIcon
                          type="button"
                          variant="subtle"
                          size="sm"
                          aria-label="クリップボードのURLを開く"
                          onClick={pasteUrl}
                        >
                          <Icons.paste size={IconSize.menu} />
                        </ActionIcon>
                      </Tooltip>
                      <ActionIcon
                        type="submit"
                        variant="subtle"
                        size="sm"
                        aria-label="URLを開く"
                      >
                        <Icons.forward size={IconSize.menu} />
                      </ActionIcon>
                    </Group>
                  }
                  rightSectionWidth={58}
                  size="sm"
                  aria-label="ブラウザのアドレス"
                />
              </form>
              {detached ? (
                <Tooltip label="アプリ内の表示に戻す">
                  <ActionIcon
                    variant="light"
                    color="piep"
                    aria-label="アプリ内の表示に戻す"
                    onClick={returnToApp}
                  >
                    <Icons.minimize size={IconSize.action} />
                  </ActionIcon>
                </Tooltip>
              ) : (
                <Tooltip label="大きいウィンドウで開く（Ctrl+Sで候補取得）">
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    aria-label="大きいウィンドウで開く"
                    onClick={openSourceInWindow}
                  >
                    <Icons.maximize size={IconSize.action} />
                  </ActionIcon>
                </Tooltip>
              )}
            </Group>
          </div>
          <div
            ref={browserViewportRef}
            className="browser-viewport"
            data-detached={detached || undefined}
          >
            {runtime && detached && (
              <Stack
                align="center"
                justify="center"
                h="100%"
                p="xl"
                ta="center"
                gap="sm"
              >
                <ThemeIcon size={64} radius="xl" variant="light">
                  <Icons.externalLink size={IconSize.hero} />
                </ThemeIcon>
                <Title order={3} fz="h4">
                  大きいウィンドウで表示中
                </Title>
                <Text size="sm" c="dimmed" maw={460}>
                  {getProvider(source).label}
                  は別ウィンドウで開いています。右の保存候補はそのまま使えます。ウィンドウを閉じると、このページがここに戻ります。
                </Text>
                <Text size="xs" c="dimmed" maw={460} className="line-clamp-2">
                  {currentUrl}
                </Text>
                <Group mt="xs">
                  <Button
                    variant="light"
                    leftSection={<Icons.minimize size={IconSize.menu} />}
                    onClick={returnToApp}
                  >
                    アプリ内に戻す
                  </Button>
                  <Button
                    variant="default"
                    leftSection={<Icons.externalLink size={IconSize.menu} />}
                    onClick={openSourceInWindow}
                  >
                    ウィンドウを前面に
                  </Button>
                </Group>
              </Stack>
            )}
            {!runtime && (
              <Stack
                align="center"
                justify="center"
                h="100%"
                p="xl"
                ta="center"
              >
                <ThemeIcon size={72} radius="xl" variant="light">
                  <Icons.browser size={IconSize.hero} />
                </ThemeIcon>
                <Title order={3}>内蔵ブラウザ</Title>
                <Text size="sm" c="dimmed" maw={430}>
                  Tauriアプリでは、この領域に{getProvider(source).label}
                  が表示されます。ページを移動して右側の「候補を取得」を押します。
                </Text>
                <Button
                  component="a"
                  href={getProvider(source).homeUrl!}
                  target="_blank"
                  rel="noopener noreferrer"
                  variant="light"
                  rightSection={<Icons.externalLink size={IconSize.menu} />}
                >
                  公式サイトを開く
                </Button>
              </Stack>
            )}
          </div>
        </section>

        <div
          className="save-resizer"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="保存候補パネルの幅を変更"
          aria-valuemin={260}
          aria-valuenow={candidateWidth}
          aria-valuetext={`${candidateWidth}px。左右の矢印キーで変更`}
          onPointerDown={startCandidateResize}
          onKeyDown={resizeCandidateWithKeyboard}
        >
          <Icons.drag size={IconSize.menu} />
        </div>

        <aside
          className="candidate-pane"
          data-collapsed={candidateCollapsed || undefined}
        >
          {candidateCollapsed ? (
            <Stack
              className="candidate-rail"
              align="center"
              gap={4}
              py="sm"
              h="100%"
            >
              <ActionIcon
                className="candidate-rail__action"
                variant="subtle"
                color="gray"
                size="lg"
                aria-label="保存候補を開く"
                onClick={() => setCandidateCollapsed(false)}
              >
                <Icons.panelOpen size={IconSize.nav} />
              </ActionIcon>
              <Divider w={30} />
              <ActionIcon
                className="candidate-rail__action"
                variant="light"
                color={analysisStale ? "yellow" : "piep"}
                size="lg"
                loading={analyzing}
                disabled={!runtime || saving || !canAnalyze}
                aria-label={analyzeLabel}
                onClick={() => analyze()}
              >
                {analysisStale ? (
                  <Icons.retry size={IconSize.action} />
                ) : (
                  <Icons.search size={IconSize.action} />
                )}
              </ActionIcon>
              <div
                className="candidate-rail__summary"
                role="status"
                aria-label={
                  items.length
                    ? `保存候補 ${items.length}件中${selectedCount}件を選択`
                    : "保存候補はまだありません"
                }
              >
                <Icons.select size={IconSize.action} />
                <Text component="span" fz={9} fw={700}>
                  {items.length ? `${selectedCount}/${items.length}` : "–"}
                </Text>
              </div>
              <div className="candidate-rail__spacer" />
              {saving && (
                <div
                  className="candidate-rail__progress"
                  role="status"
                  aria-label={
                    progress
                      ? `${canceling ? "中止しています" : progress.text} ${progress.current}/${progress.total}`
                      : "保存の準備をしています"
                  }
                >
                  {canceling ? (
                    <Icons.pending size={IconSize.action} />
                  ) : (
                    <Loader size={IconSize.action} />
                  )}
                  <Text component="span" fz={9} fw={700}>
                    {progress ? `${progress.current}/${progress.total}` : "…"}
                  </Text>
                  <Progress
                    value={
                      progress && progress.total > 0
                        ? (progress.current / progress.total) * 100
                        : 0
                    }
                    animated={!canceling}
                    color={canceling ? "gray" : undefined}
                    size={3}
                    w={30}
                    aria-hidden
                  />
                </div>
              )}
              {!saving && (
                <ActionIcon
                  className="candidate-rail__action"
                  variant="light"
                  color="piep"
                  size="lg"
                  disabled={saveActionDisabled}
                  aria-label={saveActionLabel}
                  onClick={execute}
                >
                  <Icons.collect size={IconSize.action} />
                </ActionIcon>
              )}
              {saving && (
                <ActionIcon
                  className="candidate-rail__action"
                  variant="outline"
                  color="red"
                  size="lg"
                  loading={canceling}
                  disabled={canceling}
                  aria-label={canceling ? "中止しています" : "保存を中止"}
                  onClick={() =>
                    saveOperationRef.current &&
                    requestOperationCancel(saveOperationRef.current.id)
                  }
                >
                  <Icons.cancel size={IconSize.action} />
                </ActionIcon>
              )}
              <Divider w={30} />
              <ActionIcon
                className="candidate-rail__action"
                variant="subtle"
                color="gray"
                size="lg"
                aria-label="ライブラリを開く"
                onClick={() => navigate("/library")}
              >
                <Icons.library size={IconSize.action} />
              </ActionIcon>
            </Stack>
          ) : (
            <Stack h="100%" gap={0}>
              <Box p="md">
                <Group justify="space-between" mb="xs" wrap="nowrap" align="flex-start">
                  <Box miw={0}>
                    <Text fw={750}>保存候補</Text>
                    <Text size="xs" c="dimmed">
                      {/* 複数ページの指定は、常にある説明の段に出す。専用の段を立てると、
                        一覧とそれ以外のページを行き来するたびにパネルが上下に動く。 */}
                      {canReadNextPages && listRead.pages > 1
                        ? `${listRead.pages}ページ · ${listRead.intervalSeconds}秒ごと${listRead.stopAtSaved ? (readsFollowing ? " · 登録済みで止める" : " · 保存済みで止める") : ""}`
                        : readsFollowing ? `一覧から${profile.person}を読み取れます` : canReadPage ? "表示中の一覧から作品を読み取れます" : targetLabel(source, targetKind)}
                    </Text>
                  </Box>
                  <Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
                    {canReadNextPages && (
                      <Tooltip label="読み取りの設定">
                        <ActionIcon
                          variant={listOptionsOpen ? "light" : "subtle"}
                          color="gray"
                          aria-label="読み取りの設定"
                          aria-expanded={listOptionsOpen}
                          disabled={Boolean(listProgress)}
                          onClick={() => setListOptionsOpen((open) => !open)}
                        >
                          <Icons.settings size={IconSize.action} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                    <Tooltip label="保存候補をたたむ">
                      <ActionIcon
                        variant="subtle"
                        color="gray"
                        aria-label="保存候補をたたむ"
                        onClick={() => setCandidateCollapsed(true)}
                      >
                        <Icons.panelClose size={IconSize.action} />
                      </ActionIcon>
                    </Tooltip>
                  </Group>
                </Group>
                {/* 帯を割り込ませない。取り直しを頼む相手は、取り直すボタンである。
                  独立した警告として一段挟むと、押す場所と読む場所が離れるうえ、
                  ページを移るたびにパネル全体が上下に飛ぶ。 */}
                <Button
                  fullWidth
                  color={analysisStale ? "yellow" : undefined}
                  leftSection={
                    analyzing ? undefined : analysisStale ? (
                      <Icons.retry size={IconSize.menu} />
                    ) : (
                      <Icons.search size={IconSize.menu} />
                    )
                  }
                  loading={analyzing}
                  disabled={!runtime || saving || !canAnalyze}
                  onClick={() => analyze()}
                >
                  {analyzeLabel}
                </Button>
                {listProgress && (
                  <Group justify="space-between" gap="xs" mt={6} wrap="nowrap">
                    <Text size="xs" c="dimmed" role="status">{listProgress.page} / {listProgress.pages}ページ目まで（{listProgress.works}{readsFollowing ? "人" : "件"}）</Text>
                    <DangerButton size="compact-xs" style={{ flexShrink: 0 }} onClick={() => { if (analysisRunRef.current) analysisRunRef.current.cancelled = true; }}>止める</DangerButton>
                  </Group>
                )}
                {canReadNextPages && listOptionsOpen && !listProgress && (
                  <Stack gap={6} mt={6}>
                    <Group gap="xs" grow align="flex-start">
                      <NumberInput
                        size="xs"
                        label="ページ数"
                        min={1}
                        max={MAX_LIST_PAGES}
                        allowDecimal={false}
                        clampBehavior="blur"
                        value={listReadSettings.pages}
                        onChange={(value) => setListReadSettings((current) => ({ ...current, pages: Number(value) }))}
                      />
                      <NumberInput
                        size="xs"
                        label="間隔（秒）"
                        min={MIN_LIST_INTERVAL_SECONDS}
                        max={MAX_LIST_INTERVAL_SECONDS}
                        allowDecimal={false}
                        clampBehavior="blur"
                        value={listReadSettings.intervalSeconds}
                        onChange={(value) => setListReadSettings((current) => ({ ...current, intervalSeconds: Number(value) }))}
                      />
                    </Group>
                    <Switch
                      size="xs"
                      label={readsFollowing ? "登録済みだけのページで止める" : "保存済みだけのページで止める"}
                      checked={listRead.stopAtSaved}
                      onChange={(event) => { const stopAtSaved = event.currentTarget.checked; setListReadSettings((current) => ({ ...current, stopAtSaved })); }}
                    />
                    <Text size="xs" c="dimmed">
                      {listRead.pages > 1
                        ? "ブラウザでログイン中のアカウントで次のページを開くので、その分の通信が増えます。保存は取得用の接続で行います。"
                        : "手で次のページへ進んで読んでも、候補に足していきます。"}
                    </Text>
                  </Stack>
                )}
              </Box>
              <Divider />
              <Group
                justify="space-between"
                px="md"
                py="sm"
                gap="xs"
                wrap="nowrap"
              >
                <Group gap={6} miw={0} wrap="nowrap">
                  <Text size="xs" c="dimmed">
                    {items.length
                      ? `${selectedCount} / ${items.length}件を選択`
                      : "候補はまだありません"}
                  </Text>
                  {/* 古いのは一覧そのものなので、印は一覧の見出しに付く。読み上げ
                    にも出るよう status にしてある - 見えている人には色が、
                    見えていない人には言葉が要る。 */}
                  {analysisStale && items.length > 0 && (
                    <Tooltip
                      label="取得したときのページから移動しています"
                      multiline
                      w={220}
                    >
                      <Badge
                        color="yellow"
                        variant="light"
                        size="sm"
                        role="status"
                        style={{ flexShrink: 0 }}
                      >
                        古い
                      </Badge>
                    </Tooltip>
                  )}
                </Group>
                {items.length > 0 && (
                  <Group gap={6} wrap="nowrap">
                    <Button
                      variant="subtle"
                      size="compact-xs"
                      onClick={() =>
                        setItems((rows) =>
                          rows.map((item) => item.status === "held" ? item : { ...item, selected: true }),
                        )
                      }
                    >
                      すべて
                    </Button>
                    <Button
                      variant="subtle"
                      color="gray"
                      size="compact-xs"
                      onClick={() =>
                        setItems((rows) =>
                          rows.map((item) => ({ ...item, selected: false })),
                        )
                      }
                    >
                      解除
                    </Button>
                  </Group>
                )}
              </Group>
              <ScrollArea
                flex={1}
                px="md"
                type="auto"
                className="candidate-list"
                data-stale={(analysisStale && items.length > 0) || undefined}
              >
                {followedRows.length > 0 ? (
                  <FollowedUsersList
                    rows={followedRows}
                    adding={addingToWatch}
                    person={profile.person}
                    onToggle={(userId, selected) => setFollowedUsers((current) => ({ ...current, items: current.items.map((row) => row.userId === userId ? { ...row, selected } : row) }))}
                    onAdd={addFollowedUsersToWatch}
                  />
                ) : (
                  <Stack gap="xs" pb="md">
                    {!items.length && !analyzing && (
                      <EmptyCandidates supportedPages={profile.supportedPages} />
                    )}
                    {items.map((item) => (
                      <CandidateRow
                        key={item.id}
                        item={item}
                        disabled={saving}
                        onToggle={toggleCandidate}
                      />
                    ))}
                  </Stack>
                )}
              </ScrollArea>
              <Divider />
              <Box p="md">
                {progress && (
                  <Stack gap={5} mb="sm" role="status" aria-live="polite">
                    <Group justify="space-between" wrap="nowrap">
                      <Text size="xs" className="line-clamp-1" flex={1} miw={0}>
                        {canceling
                          ? `中止しています… ${progress.text}`
                          : progress.text}
                      </Text>
                      <Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
                        {progress.current}/{progress.total}
                      </Text>
                    </Group>
                    <Progress
                      value={(progress.current / progress.total) * 100}
                      animated={!canceling}
                      color={canceling ? "gray" : undefined}
                      aria-label={`保存進捗 ${progress.current}/${progress.total}`}
                    />
                  </Stack>
                )}
                {saving ? (
                  <Group grow>
                    <Button
                      size="md"
                      leftSection={<Icons.collect size={IconSize.action} />}
                      loading
                    >
                      {canceling ? "中止待ち" : "保存中"}
                    </Button>
                    {/* 押したことが返らないボタンは、押せなかったのと同じ。
                        実際に止まるのは次の切れ目でも、返事はその場で返す。 */}
                    <DangerButton
                      size="md"
                      leftSection={<Icons.cancel size={IconSize.action} />}
                      loading={canceling}
                      disabled={canceling}
                      onClick={() =>
                        saveOperationRef.current &&
                        requestOperationCancel(saveOperationRef.current.id)
                      }
                    >
                      {canceling ? "中止しています" : "中止"}
                    </DangerButton>
                  </Group>
                ) : (
                  <Button
                    fullWidth
                    size="md"
                    leftSection={<Icons.collect size={IconSize.action} />}
                    disabled={saveActionDisabled}
                    onClick={execute}
                  >
                    {saveActionLabel}
                  </Button>
                )}
                <Button
                  fullWidth
                  mt="xs"
                  variant="subtle"
                  color="gray"
                  leftSection={<Icons.library size={IconSize.menu} />}
                  onClick={() => navigate("/library")}
                >
                  ライブラリを開く
                </Button>
              </Box>
            </Stack>
          )}
        </aside>
      </div>
    </div>
  );
}
