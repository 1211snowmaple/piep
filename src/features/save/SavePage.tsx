import { useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type SetStateAction } from "react";
import {
  Button,
  Group,
  Stack,
  Text,
  ThemeIcon,
  Title,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useLocalStorage } from "@mantine/hooks";
import { useQueryClient } from "@tanstack/react-query";
import { Icons, IconSize } from "@/lib/icons";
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
import { CandidatePane, type CandidateNotice, type SaveNote } from "./CandidatePane";
import { CandidateRail } from "./CandidateRail";
import { SaveToolbar } from "./SaveToolbar";
import { SAVE_SOURCES, saveHistoryDetail, saveJobWork, targetLabel } from "./saveSources";
import { applyJobItemState, isPendingSave, isSelectableItem, jobItemStatesById, summarizeSaveJob } from "./saveJobRows";
import { mergeFollowedUsers, type FollowedUserRow } from "./FollowedUsersList";
import { DEFAULT_LIST_READ_OPTIONS, listReadCount, listReadLabel, normalizeListReadOptions, readListPages, type ListReadStop } from "@shared/pageListReader";
import { beginSaveDraftAnalysis, consumeListRead, isLatestSaveDraftAnalysis, readSaveDraft, subscribeSaveDraft, updateSaveDraft, type SaveJobRun, type SaveSource } from "./saveDraft";
import { errorMessage, formatNumber, dayTime } from "@/lib/format";
import { getProvider } from "@/lib/providers";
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
import { upsertUpdateTarget } from "@/services/dbApi";
import { getIpc } from "@/services/ipc";
import { loadSchedule } from "@/features/updates/updateSchedule";
import { invalidateWorkSetViews } from "@/features/library/workSetInvalidation";
import { subscribeTauriEvent } from "@/services/eventBus";
import { getConnectionStatus } from "@/services/authApi";
import {
  requestOperationCancel,
  startOperation,
  useOperationJobs,
  type OperationController,
  type OperationJob,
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
  if (truncated) return "作品が多いため、途中までを読み取ったページがあります。";
  if (stop === "saved") return `${person ? "監視中" : "保存済み"}だけのページに着いたので止めました。`;
  if (stop === "end") return `新しい${person ?? "作品"}が無くなったので止めました。`;
  if (stop === "moved") return "別のページへ移ったので止めました。";
  if (stop === "cancelled") return "途中で止めました。";
  if (stop === "full") return "一度に読める数に届いたので止めました。";
  return pages > 1 ? "指定のページ数を読みました。" : "表示されている分だけです。";
}

/** 保存ボタンの上の一行。いま進んでいる処理か、前の保存がどうなったかを言う。 */
function saveNote(jobs: OperationJob[], busy: boolean, open: { library: () => void; operations: () => void }): SaveNote {
  const operations = { label: "処理状況", onClick: open.operations };
  const saves = jobs.filter((job) => job.kind === "save");
  const active = saves.find((job) => ["queued", "running", "canceling"].includes(job.status));
  if (active) return { tone: "quiet", text: `保存しています ${formatNumber(active.current)} / ${formatNumber(active.total ?? 0)}`, link: operations };
  if (busy) return { tone: "quiet", text: "新作・改稿の処理が進んでいます", link: operations };
  const library = { label: "ライブラリ", onClick: open.library };
  const last = saves[0];
  if (!last) return { tone: "quiet", text: "保存した作品はライブラリに入ります", link: library };
  const at = dayTime(last.finishedAt ?? last.updatedAt);
  const what = last.total === null ? "保存" : `${formatNumber(last.total)}作品の保存`;
  if (last.status === "completed") return { tone: "ok", text: `${at}に${what}が終わりました`, link: library };
  if (last.status === "canceled") return { tone: "quiet", text: `${at}に${what}を中止しました`, link: operations };
  if (last.status === "failed") return { tone: "bad", text: `${at}の${what}で、保存できない作品がありました`, link: operations };
  return { tone: "warn", text: `${at}の${what}が途中で止まりました`, link: operations };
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
  const nativeBrowser = !getIpc().isPreview;
  // 保存のジョブはこの画面を離れても Rust で動き続ける。画面に戻ったら
  // ジョブの共有状態を読み、画面を開く前から進んでいた分を表示する。
  const operationJobs = useOperationJobs();
  const updateJobs = useUpdateJobSummaries(nativeBrowser);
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
  // 大きいウィンドウを開いたら、そちらに表示を引き継ぐ。
  // 同じ取得元の窓が二つあるとログインの状態が競合し、
  // 埋め込み WebView もアプリの画面に重なり続ける。
  const [detached, setDetached] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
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
    setAnalysisError(null);
    setListProgress(null);
  }, [source]);
  const executeRef = useRef<() => void>(() => undefined);

  useEmbeddedBrowserOverlay(browserViewportRef, nativeBrowser && !detached);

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

  // 戻るときの候補は直近の数件に絞る。同じページは一度だけ載せる。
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
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width < 100 || rect.height < 100) return null;
    return {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }, []);

  const positionBrowser = useCallback(
    async (url: string) => {
      const bounds = readBounds();
      if (!bounds) return;
      await openEmbeddedBrowser(url, bounds);
      // WebView の作成が遅れても、次の位置合わせで反映できるようにする。
      appliedBoundsRef.current = "";
    },
    [readBounds],
  );

  // 大きさを変えるときは URL を渡さない。画面内の遷移では URL の控えが
  // 遅れて更新されるので、開く処理を流用するとドラッグ中に古いページへ戻る。
  //
  // 描画後に WebView が作られたり、作る前に監視の通知が届いたり、
  // 表示倍率が変わったりすると、WebView と画面上の枠がずれる。
  // 最後に反映した矩形と比べるだけなら定期的にも実行でき、
  // 通知だけでは拾えなかったずれも戻せる。
  const appliedBoundsRef = useRef<string>("");
  const initializedSourceRef = useRef<SaveSource | null>(null);
  // IPC に渡った WebView の作成は中止できない。取得元の初期化を順に
  // 実行し、前の取得元の作成が遅れて完了しても現在の画面を奪わないようにする。
  const browserInitQueueRef = useRef<Promise<void>>(Promise.resolve());
  const detachedRef = useRef(detached);
  detachedRef.current = detached;
  // 大きいウィンドウが現在受け持つ取得元。切り替えの途中は画面の URL が
  // 先に変わり、新しい窓ができるまでは両者が一致しない。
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
    const sourceChanged = initializedSourceRef.current !== source;
    initializedSourceRef.current = source;
    const initialize = async () => {
      // 移動が確定したあとに前の取得元の窓を閉じる。切り替えを頼んだ時点で
      // 閉じると、未保存の作業を残してこの画面にとどまったときに窓が無くなる。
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
        // 大きいウィンドウへ引き継いだら、表示を担う窓は一つにする。
        // 前回の初期化が中断して残った埋め込み WebView も閉じる。
        await destroyEmbeddedBrowser().catch(() => undefined);
        // 取得元ごとの大きいウィンドウが残っていたら、一つに戻す。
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
        // WebView の作成は中止できない。次の切り替えが先に決まったら、
        // 遅れて開いた古い窓を閉じてから新しい窓を開く。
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
      // `openEmbeddedBrowser` は中止できない。IPC の待ち時間中に取得元が
      // 変わったら、遅れて開いた窓を閉じてから現在の取得元の処理に進む。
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
    return () => {
      cancelled = true;
      const browserUrl = currentUrlRef.current;
      updateSaveDraft(source, (current) => current.browserUrl === browserUrl
        ? current : { ...current, browserUrl });
    };
  }, [positionBrowser, rememberVisit, requestedUrl, source]);
  useEffect(() => {
    if (!nativeBrowser) return;
    const element = browserViewportRef.current;
    if (!element) return;
    // 位置合わせは一フレームに一度までにまとめる。ドラッグ中の
    // 位置の変化をすべて IPC に送ると、細かな移動のたびに呼び出すことになる。
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(syncBrowserBounds);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    // 候補欄の開閉や境目のドラッグでもブラウザーの枠が動く。
    // ブラウザーの枠に加えて保存画面全体を監視する。
    if (layoutRef.current) observer.observe(layoutRef.current);
    window.addEventListener("resize", schedule);
    // 監視で拾えない変化は定期的に見る。矩形が動いたときだけ反映する。
    const reconcile = window.setInterval(syncBrowserBounds, 700);
    // 入力中はアドレス欄を更新しない。裏で URL を読むたびに入力が消えるため。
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
    // 大きいウィンドウのページも追う。「候補を取得」は、どちらの窓を
    // 使っていても同じ `currentUrl` を参照する。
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
    // 外部ページの WebView には Tauri の IPC を入れないため、
    // 画面内の遷移はイベントで受け取れない。
    // 一つの定期確認が URL の更新と窓が閉じたことの確認を兼ねる。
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
      // 非表示の WebView も描画処理や展開済みの画像、GPU の描画領域を保つ。
      // 保存画面から離れるときに閉じ、戻ってから作り直す。
      destroyEmbeddedBrowser().catch(() => undefined);
    };
  }, [rememberVisit, nativeBrowser, source, syncBrowserBounds]);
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
  // ダウンロード中にデスクトップの窓を閉じると、残りの保存が途切れる。
  // 移動のほうは止めない - この画面を離れても保存は走り続け、進行状況も中止も
  // 処理状況に残る。閉じるときだけは本当に消えるので、そこでは訊く。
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
          message: "進行状況と中止は、左下の処理状況から操作できます",
        });
      }
    },
    [],
  );

  // 保存ボタンが名乗る件数は、実際に取りに行く件数と同じでなければならない。
  // 済んだものは対象から外れるので、失敗が混じったあとは選択数と食い違う。
  const pendingCount = items.filter(isPendingSave).length;
  const retryCount = items.filter(
    (item) => isPendingSave(item) && item.status === "failed",
  ).length;
  const saveActionDisabled = !nativeBrowser || (!pendingCount && !unconfirmedJob) || activeJob || analyzing || checkingSaveResult;
  const saveActionLabel = activeJob && !saving
    ? "ほかの保存・確認が終わるまで待っています"
    : checkingSaveResult
    ? "前回の結果を確認しています"
    : unconfirmedJob
    ? pendingCount ? "前回の結果を確認して保存" : "前回の保存結果を確認"
    : !pendingCount
    ? "作品を保存"
    : retryCount === pendingCount
      ? `失敗した${formatNumber(pendingCount)}作品を再試行`
      : `${formatNumber(pendingCount)}作品を保存`;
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
  const readRange = canReadNextPages ? listReadLabel(listRead) : null;
  // 古いのは一覧のほう。一覧が無いうちは、古くなりようがない。
  const analyzeLabel = `${readRange ? `${readRange}の` : canReadPage || (lastAnalysisKey && lastAnalysisKey !== downloadTargetKey(currentUrl)) ? "このページの" : ""}${readsFollowing ? profile.person : "候補"}を取得`;
  const analysisStale =
    items.length > 0 &&
    Boolean(lastAnalysisKey) &&
    lastAnalysisKey !== downloadTargetKey(currentUrl);
  const navigateBrowser = async (url: string) => {
    const normalized = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    setCurrentUrl(normalized);
    setAddress(normalized);
    // アドレス欄の操作を現在表示している窓へ届け、引き継いだあとも同じ欄を使う。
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
      notifications.show({ color: "green", title: `${added.size}人を監視対象に追加しました`, message: "「新作・改稿」で確認できます" });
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
      if (!nativeBrowser) {
        window.open(currentUrl, "_blank", "noopener,noreferrer");
        return;
      }
      const reused = await openStandaloneBrowser(currentUrl, {
        source,
      });
      // 別ウィンドウが表示を受け持つ。非表示の埋め込みも残すと、
      // 描画に使う資源を二重に確保することになる。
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
          "候補の取得と保存は、この画面で続けられます。ウィンドウを閉じるとアプリ内に戻ります。",
      });
    } catch (error) {
      notifications.show({
        color: "red",
        title: "大きいウィンドウを開けません",
        message: errorMessage(error),
      });
    }
  };

  /** 大きいウィンドウの最後のページを、アプリ内の枠に戻す。 */
  const reattachBrowser = useCallback(
    async (url: string) => {
      // 一度の閉じる操作を、イベントと定期確認の両方が拾うことがある。
      if (!detachedRef.current) return;
      detachedRef.current = false;
      detachedSourceRef.current = null;
      setDetached(false);
      if (!nativeBrowser) return;
      appliedBoundsRef.current = "";
      // 別ウィンドウに切り離すと埋め込み WebView を閉じる。
      // 戻すときは、大きいウィンドウで表示していたページを指定して作り直す。
      await positionBrowser(url).catch(() => undefined);
      await setEmbeddedBrowserVisible(true).catch(() => undefined);
      syncBrowserBounds();
    },
    [positionBrowser, nativeBrowser, syncBrowserBounds],
  );

  const returnToApp = async () => {
    const url = currentUrl;
    await closeStandaloneBrowser(source).catch(() => undefined);
    await reattachBrowser(url);
  };
  // URL が変わるたびに購読し直さず、参照を通して最新の戻す処理を呼ぶ。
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
    // 候補欄の幅は実際の行を基準に制限する。保存画面は横にスクロール
    // できないので、行からはみ出すと操作できなくなる。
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
    const described = describeDownloadTarget(analysisUrl);
    const fetcher = profile.targets[described.kind];
    const target = fetcher ? described.kind : "unsupported";
    const readsPage = target === "unsupported" && pageListSource(analysisUrl) === source;
    // 一覧の読み取りは開いている画面を読むだけなので、取得用の接続を使わない。
    if (!authConnected && !readsPage)
      return notifications.show({
        color: "yellow",
        title: `${getProvider(source).label}に接続してください`,
        message: "設定で取得用の接続をすると、候補を取得できます",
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
    setAnalysisError(null);
    setProgress(null);
    try {
      if (readsPage) {
        const { pageType, person } = profile;
        const browser = detachedRef.current ? "standalone" : "embedded";
        const options = nextPagedListUrl(analysisUrl) ? listRead : { ...listRead, range: false, pages: 1 };
        const pageCount = listReadCount(options);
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
            if (pageCount > 1) setListProgress({ page: pagesRead, pages: pageCount, works: total });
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
              ? listReadStopMessage(result.stop, pageCount, true, readsUsers ? person : null)
              : options.range ? "指定したページに何もありません。ページの番号を確かめてください" : "一覧が表示されてから、もう一度読み取ってください",
          });
          return;
        }
        const unit = readsUsers ? "人" : "作品";
        notifications.show({
          color: "green",
          title: `${result.pagesRead > 1 ? `${result.pagesRead}ページ` : options.range ? `${options.from}ページ目` : "このページ"}から${result.total}${unit}を読み取りました`,
          message: `${result.saved ? `${result.saved}${unit}は${readsUsers ? "監視中" : "保存済み"}です。` : ""}${listReadStopMessage(result.stop, pageCount, result.truncated, readsUsers ? person : null)}`,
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
        title: `${formatNumber(next.length)}作品の候補を取得しました`,
        message: truncated ? "作品が多いため、途中までを表示しています。" : "保存する作品を選んでください",
      });
    } catch (error) {
      if (!isCurrent()) return;
      // 候補が無ければ列の中に理由を残す。すぐ消える知らせだけだと、
      // 空の列を見ても、取得できなかったのか、まだ取得していないのか分からない。
      setAnalysisError(errorMessage(error));
      if (candidateCollapsed || readSaveDraft(source).items.length > 0) notifications.show({
        color: "red",
        title: "候補を取得できませんでした",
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
    // 別ウィンドウは取得元ごとに見分ける。埋め込み WebView は一時的に
    // 取得元の外に移っても現在の保存画面のものなので、URL で判定して
    // 閉じる操作や保存のショートカットを捨てない。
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
        // 候補欄はどちらの窓が通知した URL も読める。裏の埋め込みまで
        // 同じページに移すと、そのページを二回読み込むだけになる。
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
      // 進捗は追い続け、イベントごとの再描画と処理状況への書き込みを抑える。
      if (!terminal && done === lastProgressDone && now - lastProgressAt < 250)
        return;
      // 画面と履歴の更新は一秒に四回まで。件数も見て、遅い保存でも
      // 進捗を知らせる。数百件を一気に保存するときの再描画と
      // localStorage への書き込みを抑える。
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
        text: snapshot.activeLabel || `${done} / ${total}作品を処理しました`,
      });
      operation.progress(
        done,
        total,
        snapshot.activeLabel || `${done} / ${total}作品を処理しました`,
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

    // 進捗の購読を始める前に進んだ分を、最初の全件取得で揃える。
    // そのあとのイベントは対象の一行だけを更新する。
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
    if ((!pendingCount && !previousJob) || !nativeBrowser || savingRef.current || activeJob || analyzingRef.current)
      return;
    if (!authConnected)
      return notifications.show({
        color: "yellow",
        title: `${getProvider(source).label}に接続してください`,
        message: "保存には取得用の接続が必要です。設定から接続できます",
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
      label: `${formatNumber(selected.length)}作品の保存`,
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
        message = `${tally}。「新作・改稿」から再開できます`;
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

  const saveProgress = saving ? {
    text: progress?.text ?? "保存の準備をしています",
    current: progress?.current ?? 0,
    total: progress?.total ?? pendingCount,
    canceling,
    onCancel: () => { if (saveOperationRef.current) void requestOperationCancel(saveOperationRef.current.id); },
  } : null;
  const save = { label: saveActionLabel, disabled: saveActionDisabled, onStart: execute };
  const analysis = {
    label: analyzeLabel,
    running: analyzing,
    disabled: saving || !canAnalyze,
    onStart: () => { void analyze(); },
    pages: listProgress && { ...listProgress, unit: readsFollowing ? "人" : "作品" },
    onStop: () => { if (analysisRunRef.current) analysisRunRef.current.cancelled = true; },
  };
  const known = readsFollowing ? "監視中" : "保存済み";
  const notice: CandidateNotice = analysisError
    ? { icon: Icons.failure, tone: "bad", title: "候補を取得できませんでした", description: analysisError, action: canAnalyze ? { label: "再試行", onClick: analysis.onStart } : undefined }
    : authConnected === false && !canReadPage
      ? { icon: Icons.credentials, title: `${getProvider(source).label}に接続していません`, description: "候補の取得と保存には、取得用の接続が必要です。開いているページでのログインとは別のものです。", action: { label: "接続する", onClick: () => navigate("/settings") } }
      : { icon: Icons.collect, title: "候補はまだありません", description: `${profile.supportedPages}を開いて、候補を取得してください。` };

  return (
    <div className="save-page">
      <h1 className="visually-hidden">{getProvider(source).label}から保存</h1>
      <SaveToolbar
        source={source}
        onSource={switchSource}
        pageControls={nativeBrowser && !detached}
        onBack={() => goBackEmbeddedBrowser()}
        onForward={() => goForwardEmbeddedBrowser()}
        onReload={() => reloadEmbeddedBrowser()}
        onHome={() => navigateBrowser(getProvider(source).homeUrl!)}
        history={history}
        onVisit={navigateBrowser}
        address={address}
        onAddress={setAddress}
        onAddressFocus={(focused) => { addressFocusedRef.current = focused; }}
        onPaste={pasteUrl}
        detached={detached}
        onDetach={openSourceInWindow}
        onReturn={returnToApp}
        connected={authConnected}
        onConnection={() => navigate("/settings")}
      />
      <div
        ref={layoutRef}
        className="save-layout"
        data-candidate-collapsed={candidateCollapsed || undefined}
        style={{ "--piep-candidate-width": `${candidateWidth}px` } as React.CSSProperties}
      >
        <section className="browser-pane">
          <div
            ref={browserViewportRef}
            className="browser-viewport"
            data-detached={detached || undefined}
          >
            {nativeBrowser && detached && (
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
                <Title order={2} fz="h4">
                  大きいウィンドウで表示中
                </Title>
                <Text size="sm" c="dimmed" maw={460}>
                  {getProvider(source).label}
                  のページは別のウィンドウで開いています。候補の取得と保存は、この画面で続けられます。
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
            {!nativeBrowser && (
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
                <Text size="sm" c="dimmed" maw={430} className="message--center">
                  見本のページで保存候補の表示を試せます。取得元の閲覧と作品の保存はデスクトップアプリで利用できます。
                </Text>
                <Button variant="light" onClick={() => void navigateBrowser(SAVE_SOURCES[source].previewExampleUrl)}>
                  見本のページを開く
                </Button>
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
          aria-label="保存候補"
          data-collapsed={candidateCollapsed || undefined}
        >
          {candidateCollapsed ? (
            <CandidateRail
              total={items.length}
              selected={items.filter((item) => item.selected && item.status !== "held").length}
              stale={analysisStale}
              analysis={analysis}
              saving={saveProgress}
              save={save}
              onOpen={() => setCandidateCollapsed(false)}
              onLibrary={() => navigate("/library")}
            />
          ) : (
            <CandidatePane
              items={items}
              stale={analysisStale}
              onToggle={toggleCandidate}
              onToggleAll={(selected) => setItems((rows) => rows.map((item) => isSelectableItem(item) ? { ...item, selected } : item))}
              notice={notice}
              followed={followedRows.length > 0 ? {
                rows: followedRows,
                adding: addingToWatch,
                person: profile.person,
                onToggle: (userId, selected) => setFollowedUsers((current) => ({ ...current, items: current.items.map((row) => row.userId === userId ? { ...row, selected } : row) })),
                onToggleAll: (selected) => setFollowedUsers((current) => ({ ...current, items: current.items.map((row) => row.watched ? row : { ...row, selected }) })),
                onAdd: addFollowedUsersToWatch,
              } : null}
              analysis={analysis}
              options={canReadNextPages ? {
                value: listRead,
                raw: listReadSettings,
                known,
                opened: listOptionsOpen,
                onOpened: setListOptionsOpen,
                onChange: (patch) => setListReadSettings((current) => ({ ...current, ...patch })),
              } : null}
              summary={readRange
                ? `${readRange}${listReadCount(listRead) > 1 ? `・${listRead.intervalSeconds}秒ごと` : ""}${!listRead.range && listRead.stopAtSaved ? `・${known}で止める` : ""}`
                : readsFollowing ? `一覧から${profile.person}を読み取れます` : canReadPage ? "表示中の一覧から作品を読み取れます" : targetLabel(source, targetKind)}
              onCollapse={() => setCandidateCollapsed(true)}
              saving={saveProgress}
              note={saveNote(operationJobs, activeJob, { library: () => navigate("/library"), operations: () => navigate("/operations") })}
              save={save}
            />
          )}
        </aside>
      </div>
    </div>
  );
}
