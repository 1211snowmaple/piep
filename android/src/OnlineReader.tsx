import { hasLocalPosition, adoptLocalPosition, flushLocalReading, localFinished, localPage, localPosition, localReadingKey, localReadingTime, markLocalReading, rememberReading, saveLocalPage, saveLocalPosition, type SavedPosition } from "./localReading";
import { minimumReadProgress, progressLabel, readingFinished } from "@shared/readingProgress";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { followContentLink } from "./contentLinks";
import { useAppNavigation } from "./appHistory";
import { useReaderSelection } from "./readerSelection";
import { readerMetadataForVersion } from "./readerVersion";
import { Icons } from "./icons";
import { WorkFavoriteButton } from "./FavoriteButton";
import { WorkFront } from "./WorkFront";
import { ContinuousDocument, readerMove, type ContinuousTarget, type LivePosition, type LoadedSection } from "./ContinuousDocument";
import { ReaderGuideSheet, type GuideTab } from "./ReaderGuideSheet";
import { ReaderInfoSheet, type InfoTab } from "./ReaderInfoSheet";
import { stepHit, useHitMarks, useReaderFind, type ReaderHit } from "./readerFind";
import { useBookmarks, type Bookmark } from "@shared/bookmarks";
import { anchorMark, currentAnchor, excerptAt, lineMark, linePlace, lineShift } from "@shared/readerAnchor";
import { matchRanges } from "@shared/readerSearch";
import { ReaderPager } from "./ReaderPager";
import { ReaderContinuation, readerContentEnd } from "./ReaderContinuation";
import { ReaderRail } from "./ReaderRail";
import { PullIndicator, usePullToRefresh } from "./pullToRefresh";
import { ReaderBehaviorControls, ReaderTypeControls } from "./ReaderSettings";
import { coveredTop, fillDocumentImages, isBlankDocument, readerPageHtml } from "./readerDocument";
import { readerKeyDirection } from "./readerKeyboard";
import { currentView, readShelfPosition, recordReading, refreshReading, refreshReadingWithin, sendReading, shelfReadingFor, shelfStart, type ReadingWrite, type RemoteStart } from "./readingSync";
import { connectedShelf, isCurrentShelf, NO_SHELF, onShelfConnected, SHELF_UNREACHABLE, shelfWhenConnected, shelfImageUrl, shelfPage, openShelfWork, type OpenedShelfWork, type ShelfScope } from "./shelf";
import { getOfflineAsset, getOfflineOutline, getOfflinePage, getPcMetadata, getPcWorkCollections, pcErrorMessage, sameReadingScope, sameWork, type OfflineWork, type PcCollection, type PcMetadata, type PcOutlineEntry, type PcPage, type PcWork } from "./pcApi";
import { formatNumber } from "@shared/format";
import { READER_FONTS } from "@shared/readerType";
import type { ReaderBehavior, ReaderType } from "./readerPrefs";
import { useSaveToDevice } from "./saveToDevice";

function offlineSnapshotChanged(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "offline_snapshot_changed";
}

/** 読書位置を書く本文の識別。作業中の値が変わったら、位置を書き直す合図にする。 */
function readingKey(work: PcWork): string {
  return `${localReadingKey(work)}/${work.snapshotId}/${work.editId ?? ""}`;
}

function shouldRefreshReaderMetadata(error: unknown): boolean {
  // 配信中の棚が入れ替わると、先に確定した版を取得できないこともある。
  return typeof error === "object" && error !== null && "code" in error
    && (error.code === "reader_view_changed" || error.code === "remote_error");
}

// 同期を待つのは短く。間に合わなければ手元の位置で開き、本文を先に出す。
const SYNC_WAIT_MS = 600;
const WRITE_DELAY_MS = 3000;

/** 開始位置にする棚の位置。棚から開いた本だけが持つ。 */
async function remoteStartFor(work: PcWork, document: OpenedShelfWork | null): Promise<RemoteStart | null> {
  if (!sameReadingScope(work.readingScope, connectedShelf())) return null;
  const shelf = shelfReadingFor(document);
  return shelf ? shelfStart(await readShelfPosition(shelf.entityId), localReadingTime(work), shelf) : null;
}

/** 別の端末とは文字の大きさも画面の幅も違うので、割合で戻す。 */
const positionFromRemote = (start: RemoteStart): SavedPosition => ({ page: start.page, ratio: start.ratio });

/** 本文の始まり。扉のある画面では、その下端（上に重なる帯の分は除く）。 */
function bodyStart(viewport: HTMLElement): number {
  const front = viewport.querySelector(".reader-front");
  return front ? Math.max(0, front.getBoundingClientRect().bottom - viewport.getBoundingClientRect().top + viewport.scrollTop - coveredTop(viewport)) : 0;
}

/** ページの中の、本文だけの範囲。読んだ割合は、扉の高さを含めずに数える。 */
function readSpan(viewport: HTMLElement): { start: number; length: number } {
  const start = bodyStart(viewport);
  return { start, length: Math.max(0, readerContentEnd(viewport) - start) };
}

/** 覚えた位置を画面の上端へ出すスクロール量。行が分かればその行、無ければ本文の割合で決める。 */
function savedTop(viewport: HTMLElement, saved: SavedPosition): number {
  const { start, length } = readSpan(viewport);
  const body = viewport.querySelector<HTMLElement>(".online-document");
  const shift = body && saved.line ? lineShift(viewport, body, saved.line) : null;
  return shift === null ? start + saved.ratio * length : Math.min(start + length, viewport.scrollTop + shift);
}

function lineHere(viewport: HTMLElement): Pick<SavedPosition, "line"> {
  const body = viewport.querySelector<HTMLElement>(".online-document");
  return body ? { line: linePlace(viewport, body) } : {};
}

/** 画面を送るときに一行だけ残す。読んでいた行を見失わないため。 */
function stepHeight(viewport: HTMLElement): number {
  const paper = viewport.querySelector<HTMLElement>(".reading-paper");
  const line = paper ? Number.parseFloat(getComputedStyle(paper).lineHeight) : 0;
  const keep = Number.isFinite(line) && line > 0 ? line * 1.2 : 48;
  return Math.max(1, viewport.clientHeight - keep);
}

/** 開くところ。`auto` は読みかけなら続き、まだなら扉。`front` はいつも扉。`body` は扉を飛ばして本文から。 */
export type ReaderOpening = "auto" | "front" | "body";

export function OnlineReader({ work, type, behavior, onBack, onTypeChange, onBehaviorChange, backLabel = "作品一覧に戻る", onSaved, snapshot, startPage, opening = "auto", selectedVersion = null }: { work: PcWork; type: ReaderType; behavior: ReaderBehavior; onBack: () => void; onTypeChange: (patch: Partial<ReaderType>) => void; onBehaviorChange: (patch: Partial<ReaderBehavior>) => void; backLabel?: string; onSaved?: () => void; snapshot?: OfflineWork; opening?: ReaderOpening; /** 本文検索から開くときのページ。保存した作品だけ。 */ startPage?: number; selectedVersion?: number | null }) {
  // 端末に保存した作品として開いた。
  const offline = snapshot !== undefined;
  const offlineCollections = snapshot?.collections ?? undefined;
  const offlineAuthorCover = Boolean(snapshot?.hasAuthorCover);
  const snapshotGeneration = snapshot?.savedAtMs;
  const navigation = useAppNavigation();
  const textSelection = useReaderSelection();
  const [sourceMetadata, setSourceMetadata] = useState<PcMetadata | null>(null);
  const { fontSize, lineHeight, readerWidth, fontFamily, readerTheme } = type;
  const continuous = behavior.layout === "continuous";
  const [openRetry, setOpenRetry] = useState(0);
  const [pageIndex, setPageIndex] = useState(() => offline ? startPage ?? (localFinished(work) || opening === "front" ? 0 : localPage(work)) : 0);
  const [page, setPage] = useState<PcPage | null>(null);
  const [html, setHtml] = useState("");
  const [loading, setLoading] = useState(true);
  const [imageResolutionDone, setImageResolutionDone] = useState(false);
  const [assetsReady, setAssetsReady] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  // 作品の先頭から開いた読みかけ。元の位置を越えて読むまで、記録を書き換えない。
  const [held, setHeldState] = useState<SavedPosition | null>(null);
  const heldRef = useRef<SavedPosition | null>(null);
  const setHeld = (position: SavedPosition | null) => { heldRef.current = position; setHeldState(position); };
  /** 一致を見に移っている間。元の位置と、着いた所。そこから一画面ぶん読み進めるか、作品の終わりに着くまで、記録を書き換えない。 */
  const peek = useRef<{ from: SavedPosition | null; at: { page: number; ratio: number; ended: boolean } | null; touched: boolean } | null>(null);
  const peeking = (target: number, ratio: number, ended: boolean) => {
    const now = peek.current;
    if (!now) return false;
    const viewport = scrollRef.current;
    if (!now.touched || !now.at) { now.at = { page: target, ratio, ended }; return true; }
    const length = viewport ? (continuous ? viewport.querySelector<HTMLElement>(`section[data-page="${target}"]`)?.offsetHeight ?? 0 : readSpan(viewport).length) : 0;
    // 残りが一画面より短い所へ移ると、一画面ぶんは動けない。終わりに着いたら読んだものとする。
    // 移った所でもう終わりが見えているなら、元の位置が無いときだけ。あれば「元の所へ」で戻れるように残す。
    const arrived = ended && (!now.at.ended || !now.from);
    if (!arrived && now.at.page === target && Math.abs(ratio - now.at.ratio) * length < (viewport?.clientHeight ?? 0)) return true;
    peek.current = null;
    return false;
  };
  const behindHeld = (target: number, ratio: number, ended = false) => {
    if (peeking(target, ratio, ended)) return true;
    const kept = heldRef.current;
    if (!kept) return false;
    if (target < kept.page || (target === kept.page && ratio < kept.ratio)) return true;
    setHeld(null);
    return false;
  };
  const skipFront = useRef(opening === "body");
  const { saving, saved, problem: saveProblem, save, dismiss: dismissSave } = useSaveToDevice(work, onSaved);
  const [linkProblem, setLinkProblem] = useState<string | null>(null);
  const saveMessage = saveProblem ?? (saved ? "端末に保存しました" : null);
  const message = linkProblem ?? saveMessage;
  const [outline, setOutline] = useState<PcOutlineEntry[]>([]);
  const [offlineGeneration, setOfflineGeneration] = useState<string | null>(null);
  // 本文の上に開いている面。一つずつしか開かない。
  const [sheet, setSheet] = useState<"guide" | "info" | "type" | null>(null);
  const sheetOpen = sheet !== null;
  // 本文内検索で見ている一致。
  const [chosenHit, setHit] = useState<ReaderHit | null>(null);
  const [guideTab, setGuideTab] = useState<GuideTab>("outline");
  const [infoTab, setInfoTab] = useState<InfoTab>("info");
  const [typeTab, setTypeTab] = useState<"type" | "turn">("type");
  const [readerTitleExpanded, setReaderTitleExpanded] = useState(false);
  const [readerTitleOverflow, setReaderTitleOverflow] = useState(false);
  const [barsShown, setBarsShown] = useState(true);
  const [progress, setProgress] = useState(0);
  const [dragPosition, setDragPosition] = useState<number | null>(null);
  const [enterDirection, setEnterDirection] = useState<"next" | "prev" | null>(null);
  const [continuousTarget, setContinuousTarget] = useState<ContinuousTarget | null>(null);
  const [detailWork, setDetailWork] = useState<PcWork | null>(null);
  const [reopenLatest, setReopenLatest] = useState(false);
  const [collections, setCollections] = useState<PcCollection[] | null>(offlineCollections ?? null);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const scrollRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // 読み込めなかったときだけ、一番上で下へ引いて読み込み直せる。読んでいる最中の引き下げは、本文のスクロールに任せる。
  const retryReader = () => {
    if (!offline && !detailWork) {
      setProblem(null);
      setLoading(true);
      setOpenRetry((current) => current + 1);
    } else {
      setRetry((current) => current + 1);
    }
  };
  // つながらずに開けなかった画面は、つながったら読み直す。
  const retryConnected = useEffectEvent(retryReader);
  useEffect(() => problem && !offline ? onShelfConnected(retryConnected) : undefined, [problem, offline]);
  const retryPull = usePullToRefresh(bodyRef, scrollRef, problem && !loading ? retryReader : null);
  const keyboardPageChange = useRef(false);
  const sheetTrigger = useRef<HTMLElement | null>(null);
  const readerTitleRef = useRef<HTMLHeadingElement>(null);
  const touching = useRef(false);
  const swallowClick = useRef(false);
  const stepGoal = useRef<{ top: number; timer: number } | null>(null);
  const latestPosition = useRef<LivePosition | null>(null);
  const flushContinuous = useRef<(() => void) | null>(null);
  const targetNonce = useRef(0);
  // 検索から開いたときは、そのページの頭から。前に読んだ位置へは戻さない。
  const pendingRestore = useRef<SavedPosition | null>(offline && startPage === undefined && opening !== "front" && hasLocalPosition(work) ? localPosition(work) : null);
  const pendingSpot = useRef<{ page: number; spot: NonNullable<ContinuousTarget["spot"]> } | null>(null);
  const [spotRequest, setSpotRequest] = useState(0);
  const [remoteOffer, setRemoteOffer] = useState<RemoteStart | null>(null);
  // 最初に開いたページは読み進めた印ではないので、送らない。
  const syncedPage = useRef<number | null>(null);
  const guidedPage = useRef(false);
  const queuedWrite = useRef<ReadingWrite | null>(null);
  const writeTimer = useRef<number | null>(null);
  const dismissedRemote = useRef(0);
  const currentPage = useRef(pageIndex);
  currentPage.current = pageIndex;
  // 棚で開いた一冊。本文・目次・挿絵はそこから読む。
  const openedWork = useRef<{ library: ShelfScope; document: OpenedShelfWork } | null>(null);
  const readingWork = detailWork ?? work;
  const textReady = offline || detailWork !== null;
  const positionKey = offline || detailWork ? readingKey(readingWork) : null;
  // 開く前から読了だった作品。読み返して頭へ戻ったら、読みかけでなく読了に戻す。棚から開く本は届いてから決まる。
  const openedFinished = useRef<boolean | null>(offline ? localFinished(work) : null);

  useLayoutEffect(() => {
    if (!keyboardPageChange.current) return;
    keyboardPageChange.current = false;
    scrollRef.current?.focus();
  }, [page?.page]);

  const reportPosition = (position: LivePosition) => {
    latestPosition.current = position;
    const { page, pageCount, ratio, atPageEnd } = position;
    const done = readingFinished(page, pageCount, atPageEnd);
    const next = done ? 1 : pageCount > 0 ? Math.min(1 - Number.EPSILON, (page + ratio) / pageCount) : 0;
    setProgress((old) => (old === 1) === done && Math.abs(old - next) < 0.002 ? old : next);
  };

  /** 本文を受け取る。ページは棚から開いた一冊を端末の中で組んである。 */
  const readPage = async (target: number): Promise<PcPage | null> => {
    const opened = openedWork.current;
    if (!opened) throw new Error("本文を読み込めませんでした。もう一度読み込んでください");
    if (isCurrentShelf(opened.library)) {
      try {
        const result = await shelfPage(opened.document, target);
        if (isCurrentShelf(opened.library)) return result;
      } catch {
        // 組み立て済みの本文が消えた場合も、開いていた版を取り直す。
      }
    }
    const library = connectedShelf();
    if (!library || library.connectionGeneration !== opened.library.connectionGeneration
      || !sameReadingScope(opened.library, library)) throw NO_SHELF;
    const sameEpoch = isCurrentShelf(opened.library);
    const document = await openShelfWork(library, readingWork, sameEpoch).catch((error: unknown) => {
      if (sameEpoch || !isCurrentShelf(library)) throw error;
      if (openedWork.current === opened) setReopenLatest(true);
      throw new Error("開いていた版を取得できませんでした");
    });
    const result = await shelfPage(document, target);
    if (!isCurrentShelf(library)) throw NO_SHELF;
    if (openedWork.current === opened) {
      openedWork.current = { library, document };
      setReopenLatest(false);
    }
    return result;
  };

  const imageSource = (assetId: number, _width: number, generation: string | null): string | Promise<string> => {
    if (offline) return getOfflineAsset(work.id, assetId, generation!).then((asset) => `data:${asset.mimeType};base64,${asset.base64}`);
    const opened = openedWork.current;
    const url = opened && isCurrentShelf(opened.library) ? shelfImageUrl(opened.document, assetId) : null;
    if (!url) throw new Error("画像を読み込めません");
    return url;
  };

  // 作品の ID・版・再試行が変わったときだけ開き直す。作品の他の値と文字の設定は、開く時点のものを使う。
  const openContext = useEffectEvent(() => ({ work, opening, setHeld }));
  useEffect(() => {
    const { work, opening, setHeld } = openContext();
    if (offline) return;
    let alive = true;
    void (async () => {
      const library = connectedShelf() ?? await shelfWhenConnected();
      if (!alive) return;
      if (!library) throw SHELF_UNREACHABLE;
      if (!sameReadingScope(work.readingScope, library)) throw NO_SHELF;
      const loadView = async (fresh = false) => {
        if (!alive || !isCurrentShelf(library)) throw NO_SHELF;
        const original = await getPcMetadata(work.id);
        if (!alive || !isCurrentShelf(library) || !sameWork(work, original.work)) throw NO_SHELF;
        const metadata = readerMetadataForVersion(original, selectedVersion);
        const document = await openShelfWork(library, metadata.work, fresh);
        return { original, metadata, document };
      };
      const [{ original, metadata, document }] = await Promise.all([
        loadView().catch((error: unknown) => {
          if (shouldRefreshReaderMetadata(error)) return loadView(true);
          throw error;
        }),
        selectedVersion === null ? refreshReadingWithin(SYNC_WAIT_MS) : Promise.resolve(),
      ]);
      if (!alive || !isCurrentShelf(library)) throw NO_SHELF;
      const start = selectedVersion === null ? await remoteStartFor(metadata.work, document) : null;
      if (!alive || !isCurrentShelf(library)) throw NO_SHELF;
      // 読み終えた作品は頭から開く。読んでいる途中で開き直したときは、いまの位置へ戻す。
      const fromStart = openedFinished.current === null && localFinished(metadata.work);
      openedFinished.current ??= start?.restart === "finished" || (!start && fromStart);
      openedWork.current = { library, document };
      setSourceMetadata(original);
      setDetailWork(metadata.work);
      if (start) {
        // 時刻だけ新しくなると、次に開いたとき古い位置を「最新」と扱ってしまう。位置も同時に書く。
        const adopted = positionFromRemote(start);
        adoptLocalPosition(metadata.work, adopted, start.deviceTime, (start.page + start.ratio) / Math.max(1, document.pageCount), start.restart);
        if (opening === "front" && !start.restart) {
          setHeld({ ...adopted, ratio: start.guide ? 0 : start.ratio });
          setPageIndex(0);
          return;
        }
        guidedPage.current = start.guide;
        pendingRestore.current = start.guide || start.restart ? null : adopted;
        setPageIndex(start.page);
      } else {
        const kept = hasLocalPosition(metadata.work) ? localPosition(metadata.work) : null;
        if (opening === "front") setHeld(kept);
        const resume = selectedVersion === null && !fromStart && opening !== "front";
        pendingRestore.current = resume ? kept : null;
        setPageIndex(resume ? localPage(metadata.work) : 0);
      }
    })().catch((error: unknown) => {
      if (!alive) return;
      setProblem(pcErrorMessage(error));
      setLoading(false);
    });
    return () => { alive = false; };
  }, [offline, work.id, selectedVersion, openRetry]);

  const capturePosition = () => {
    const viewport = scrollRef.current;
    if (continuous || !viewport || loading || problem || !page || page.page !== pageIndex) return;
    const { start, length } = readSpan(viewport);
    if (viewport.scrollTop < start - 2) return;
    const top = Math.min(Math.max(0, viewport.scrollTop - start), length);
    pendingRestore.current = {
      page: pageIndex,
      ratio: length > 0 ? top / length : 0,
      ...lineHere(viewport),
    };
  };

  const continuousJump = (goal: Omit<ContinuousTarget, "nonce">) => {
    targetNonce.current += 1;
    setContinuousTarget({ ...goal, nonce: targetNonce.current });
  };

  /** 開始位置を、一続きの読み方の形へ直す。 */
  const continuousStart = (): ContinuousTarget => {
    const saved = pendingRestore.current?.page === pageIndex ? pendingRestore.current : null;
    pendingRestore.current = null;
    if (!saved) return { page: pageIndex, front: pageIndex === 0 && startPage === undefined && !skipFront.current, restored: true, nonce: 0 };
    return { ...saved, restored: true, nonce: 0 };
  };

  const sendQueuedWrite = () => {
    if (writeTimer.current !== null) window.clearTimeout(writeTimer.current);
    writeTimer.current = null;
    const write = queuedWrite.current;
    queuedWrite.current = null;
    // 棚に届かなくても端末には置く。次につながったときに送る。
    if (write) void recordReading(write).then(() => sendReading());
  };

  const queueReadingWrite = (pageNumber: number, ratio: number, pageCount: number, atPageEnd: boolean) => {
    if (selectedVersion !== null || !positionKey || behindHeld(pageNumber, ratio, readingFinished(pageNumber, pageCount, atPageEnd))) return;
    // 読む本文の無い作品を、開いただけで読了にしない。
    if (page && isBlankDocument(page)) return;
    const time = Date.now();
    markLocalReading(readingWork, time);
    setRemoteOffer(null);
    const ended = readingFinished(pageNumber, pageCount, atPageEnd);
    const atHead = !ended && pageCount > 0 && (pageNumber + Math.max(0, ratio)) / pageCount < minimumReadProgress;
    const finished = ended || (atHead && openedFinished.current === true);
    const place = finished ? pageCount - 1 : pageNumber;
    const position = finished ? 1 : Math.min(1, Math.max(0, ratio));
    // 開いた版の写しか編集に結ぶ。端末に保存した作品は、保存した版に結ぶ。
    queuedWrite.current = {
      scope: readingWork.readingScope,
      work: readingWork.id,
      view: openedWork.current?.document.view ?? currentView(readingWork),
      page: place,
      position,
      finished,
    };
    if (writeTimer.current === null) writeTimer.current = window.setTimeout(sendQueuedWrite, WRITE_DELAY_MS);
    rememberReading(readingWork, pageCount > 0 ? (place + position) / pageCount : 0, finished);
  };

  const acceptRemote = () => {
    if (!remoteOffer || !positionKey) return;
    setHeld(null);
    markLocalReading(readingWork, remoteOffer.deviceTime);
    syncedPage.current = remoteOffer.page;
    guidedPage.current = remoteOffer.guide;
    if (continuous) {
      continuousJump({ page: remoteOffer.page, ratio: remoteOffer.guide ? 0 : remoteOffer.ratio, restored: true });
      guidedPage.current = false;
      setRemoteOffer(null);
      return;
    }
    pendingRestore.current = remoteOffer.guide ? null : positionFromRemote(remoteOffer);
    if (remoteOffer.page === pageIndex) setRetry((current) => current + 1);
    else setPageIndex(remoteOffer.page);
    setRemoteOffer(null);
  };

  const dismissRemote = () => {
    if (remoteOffer) dismissedRemote.current = remoteOffer.deviceTime;
    setRemoteOffer(null);
  };

  // PC の位置の確認は作品ごとに一度組む。版と読む作品は組んだ時点のものを使う。
  const remoteContext = useEffectEvent(() => ({ selectedVersion, readingWork }));
  useEffect(() => {
    const { selectedVersion, readingWork } = remoteContext();
    if (selectedVersion !== null || !positionKey) return;
    let alive = true;
    const check = () => {
      void refreshReading().then(() => {
        const opened = openedWork.current;
        return opened && isCurrentShelf(opened.library) ? remoteStartFor(readingWork, opened.document) : null;
      }).then((start) => {
        if (!alive || !start || start.restart || start.deviceTime <= dismissedRemote.current) return;
        const ratio = latestPosition.current?.page === currentPage.current ? latestPosition.current.ratio : 0;
        if (start.page === currentPage.current && Math.abs(start.ratio - ratio) < 0.02) return;
        // 読んでいる最中に画面を動かさない。移動するかは読者に任せる。
        setRemoteOffer(start);
      });
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") check();
      else { flushContinuous.current?.(); sendQueuedWrite(); void flushLocalReading(); }
    };
    check();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [positionKey]);

  useEffect(() => {
    // ページを移った直後は、まだ前のページの枠が残っている。その画像がそろっていても、着いた先の用意ではない。
    if (continuous || !imageResolutionDone || loading || problem || !page || page.page !== pageIndex) return;
    const viewport = scrollRef.current;
    if (!viewport) return;
    const images = [...viewport.querySelectorAll<HTMLImageElement>(".online-document img")];
    const body = viewport.querySelector<HTMLElement>(".online-document");
    const spot = body && pendingSpot.current?.page === pageIndex ? pendingSpot.current.spot(body) : null;
    const saved = pendingRestore.current?.page === pageIndex ? pendingRestore.current : null;
    const spotNode = spot instanceof Range ? spot.startContainer : spot ?? (body && saved?.line ? lineMark(body, saved.line) : null);
    // 割合で戻す位置は、全部の高さが決まらないと定まらない。
    const threshold = saved ? Number.MAX_SAFE_INTEGER : viewport.clientHeight;
    // 落ち着くのを待つのは、復元する読書位置 (または目次・しおり・検索の送り先) より前にあり、
    // 高さが分からない画像だけでよい。サーバーは幅と高さを送るので、寸法のある画像は
    // はじめから最終的な場所を取っている。
    const critical = images.filter((image) => !image.hasAttribute("width")).filter((image) => spotNode
      ? Boolean(image.compareDocumentPosition(spotNode) & Node.DOCUMENT_POSITION_FOLLOWING)
      : image.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop <= threshold);
    let frame = 0;
    const settle = () => {
      if (critical.every((image) => !image.isConnected || (!image.hasAttribute("data-asset-id") && image.complete))) {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => setAssetsReady(true));
      }
    };
    viewport.addEventListener("load", settle, true);
    viewport.addEventListener("error", settle, true);
    viewport.addEventListener("piep-asset-change", settle);
    settle();
    return () => {
      viewport.removeEventListener("load", settle, true);
      viewport.removeEventListener("error", settle, true);
      viewport.removeEventListener("piep-asset-change", settle);
      cancelAnimationFrame(frame);
    };
  }, [continuous, html, imageResolutionDone, loading, page, problem, pageIndex]);

  useLayoutEffect(() => {
    const title = readerTitleRef.current;
    if (!title) return;
    const check = () => { if (!readerTitleExpanded) setReaderTitleOverflow(title.scrollHeight > title.clientHeight + 1); };
    check();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
    observer?.observe(title);
    return () => observer?.disconnect();
  }, [readerTitleExpanded, pageIndex, fontSize, readingWork.title, html, continuous, page]);

  useEffect(() => {
    const backWindow = window as Window & { piepAndroidReaderLayerBack?: () => boolean };
    backWindow.piepAndroidReaderLayerBack = () => {
      if (sheetOpen) { setSheet(null); return true; }
      if (textSelection.stop()) return true;
      if (chosenHit) { setHit(null); return true; }
      return false;
    };
    return () => { delete backWindow.piepAndroidReaderLayerBack; };
  }, [sheetOpen, chosenHit, textSelection]);

  useEffect(() => {
    if (!sheetOpen) return;
    const opened = document.querySelector<HTMLElement>(".reader-sheet[role='dialog']");
    if (!opened?.contains(document.activeElement)) opened?.querySelector("button")?.focus();
    return () => sheetTrigger.current?.focus();
  }, [sheetOpen]);


  // ページが変わったときだけ書く。版と読む作品は書く時点のものを使う。
  const pageSaveContext = useEffectEvent(() => ({ selectedVersion, readingWork, behind: behindHeld(pageIndex, 0) }));
  const openedPage = useRef(startPage);
  useEffect(() => {
    // 検索の結果から開いただけでは、読みかけの位置を動かさない。読み進めるかページを送ったら書く。
    if (openedPage.current === pageIndex) return;
    openedPage.current = undefined;
    const { selectedVersion, readingWork, behind } = pageSaveContext();
    // 版が分からないあいだの位置は、どの本文のものか決まらないので残さない。
    if (selectedVersion !== null || !positionKey || behind) return;
    saveLocalPage(readingWork, pageIndex);
  }, [positionKey, pageIndex]);

  // 位置の記録は表示が変わったときに組み直す。版・読む作品・送り先は組んだ時点のものを使う。
  const positionContext = useEffectEvent(() => ({ selectedVersion, readingWork, queueReadingWrite, behindHeld }));
  useEffect(() => {
    const { selectedVersion, readingWork, queueReadingWrite, behindHeld } = positionContext();
    const viewport = scrollRef.current;
    if (continuous || !viewport || !positionKey || loading || problem || !page || page.page !== pageIndex) return;
    let restored = false;
    let changed = false;
    let timer: number | null = null;
    let frame = 0;
    const saved = pendingRestore.current?.page === pageIndex ? pendingRestore.current : null;
    const pageCount = page.pageCount;
    let restoredTop = 0;
    let moved = false;
    let size = { width: viewport.clientWidth, height: viewport.clientHeight };
    let fraction = 0;
    let latest: SavedPosition | null = null;
    let ended = false;
    // スクロール位置と高さの丸めがずれても、2px 以内なら末尾とする。
    const atPageEnd = (top: number) => top >= readerContentEnd(viewport) - 2;
    if (syncedPage.current === null) syncedPage.current = pageIndex;
    else if (syncedPage.current !== pageIndex) {
      syncedPage.current = pageIndex;
      // 一画面に収まるページは、開いた時点で読み切っている。最後のページなら読了まで届かせる。
      const ratio = saved?.ratio ?? (atPageEnd(0) ? 1 : 0);
      queueReadingWrite(pageIndex, ratio, pageCount, ratio >= 1);
    }
    const readPosition = () => {
      const { start, length } = readSpan(viewport);
      const top = Math.min(Math.max(0, viewport.scrollTop - start), length);
      ended = atPageEnd(viewport.scrollTop);
      fraction = viewport.scrollHeight > 0 ? viewport.scrollTop / viewport.scrollHeight : 0;
      const position: SavedPosition = {
        page: pageIndex,
        // 動かせないほど短いページは全部見えている。0 にすると最後のページで 100% に届かない。
        ratio: length > 1 ? top / length : ended ? 1 : 0,
        ...lineHere(viewport),
      };
      latest = position;
      reportPosition({ ...position, pageCount, atPageEnd: ended });
      return top;
    };
    const flush = () => {
      if (!changed || !restored || !latest) return;
      changed = false;
      if (behindHeld(latest.page, latest.ratio, readingFinished(pageIndex, pageCount, ended))) return;
      if (selectedVersion === null) saveLocalPosition(readingWork, latest);
      // 位置を戻しただけのスクロールは、読み進めた印ではない。
      if (moved) queueReadingWrite(pageIndex, latest.ratio, pageCount, ended);
    };
    /** 組み直された本文で、読んでいた行へ戻す。扉を見ていたなら、見ていた割合へ戻す。 */
    const keepReading = (place: SavedPosition | null, share: number) => {
      viewport.scrollTop = place && place.ratio > 0 ? savedTop(viewport, place) : share * viewport.scrollHeight;
      restoredTop = Math.max(0, viewport.scrollTop - readSpan(viewport).start);
      readPosition();
    };
    const onScroll = () => {
      if (!restored) return;
      // 回転の直後は高さが変わっただけで、読み進めたわけではない。
      if (size.width !== viewport.clientWidth || size.height !== viewport.clientHeight) return;
      if (Math.abs(readPosition() - restoredTop) > 2) moved = true;
      changed = true;
      if (timer === null) timer = window.setTimeout(() => { timer = null; flush(); }, 400);
    };
    const onUserInput = () => {
      skipFront.current = false;
      if (!saved || assetsReady || restored) return;
      // 画像がそろう前に読み始めた。仮に移した所から続け、もう動かさない。
      pendingRestore.current = null;
      restored = true;
      restoredTop = readPosition();
    };
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      if (size.width === viewport.clientWidth && size.height === viewport.clientHeight) return;
      size = { width: viewport.clientWidth, height: viewport.clientHeight };
      if (restored) keepReading(latest, fraction);
    });
    // 端末の文字の倍率が変わったときは、画面の大きさはそのままで本文だけが組み直る。
    const onTextScale = () => {
      const place = latest;
      const share = fraction;
      requestAnimationFrame(() => requestAnimationFrame(() => { if (restored) keepReading(place, share); }));
    };
    window.addEventListener("piep-text-scale", onTextScale);
    resize?.observe(viewport);
    viewport.addEventListener("scroll", onScroll, { passive: true });
    viewport.addEventListener("touchstart", onUserInput, { passive: true });
    viewport.addEventListener("wheel", onUserInput, { passive: true });
    viewport.addEventListener("pointerdown", onUserInput, { passive: true });
    viewport.addEventListener(readerMove, onUserInput);
    let placeAgain: (() => void) | null = null;
    if (saved) {
      const deadline = performance.now() + 2000;
      const restore = () => {
        const target = savedTop(viewport, saved);
        viewport.scrollTop = target;
        if (Math.abs(viewport.scrollTop - target) < 2 || performance.now() >= deadline) {
          restored = true;
          restoredTop = Math.max(0, viewport.scrollTop - bodyStart(viewport));
          pendingRestore.current = null;
          readPosition();
        } else frame = requestAnimationFrame(restore);
      };
      if (assetsReady) frame = requestAnimationFrame(restore);
      else {
        // 位置より上の画像は、縦横が届くまで高さが決まらない。そろうまで先頭で待たせず、
        // 今の並びで同じ所へ移し、届くたびに合わせ直す。
        placeAgain = () => { if (!restored) viewport.scrollTop = savedTop(viewport, saved); };
        placeAgain();
        reportPosition({ ...saved, pageCount, atPageEnd: false });
        viewport.addEventListener("piep-asset-change", placeAgain);
      }
    } else {
      pendingRestore.current = null;
      restored = true;
      const start = bodyStart(viewport);
      restoredTop = Math.max(0, viewport.scrollTop - start);
      if (start > 0) {
        // 扉を見ているだけなら、読み進めた印にしない。
        restoredTop = 0;
        if (skipFront.current) {
          // 扉は字体や「もっと読む」が入ると背が伸びる。落ち着くまで、本文の始まりを追う。
          const until = performance.now() + 1000;
          viewport.scrollTop = start;
          let placed = viewport.scrollTop;
          const follow = () => {
            if (!skipFront.current) return;
            if (Math.abs(viewport.scrollTop - placed) > 2 || performance.now() >= until) { skipFront.current = false; return; }
            const next = bodyStart(viewport);
            if (Math.abs(next - placed) > 1) { viewport.scrollTop = next; placed = viewport.scrollTop; }
            frame = requestAnimationFrame(follow);
          };
          frame = requestAnimationFrame(follow);
        }
      } else skipFront.current = false;
      readPosition();
    }
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      viewport.removeEventListener("touchstart", onUserInput);
      viewport.removeEventListener("wheel", onUserInput);
      viewport.removeEventListener("pointerdown", onUserInput);
      viewport.removeEventListener(readerMove, onUserInput);
      if (placeAgain) viewport.removeEventListener("piep-asset-change", placeAgain);
      window.removeEventListener("piep-text-scale", onTextScale);
      resize?.disconnect();
      cancelAnimationFrame(frame);
      if (timer !== null) window.clearTimeout(timer);
      flush();
    };
  }, [continuous, positionKey, pageIndex, page, html, loading, problem, assetsReady, fontSize, lineHeight, readerWidth, fontFamily]);

  // 上の片付けが最後の位置を積むので、この片付けはその後に走らせる。
  useEffect(() => () => { flushContinuous.current?.(); sendQueuedWrite(); void flushLocalReading(); }, []);

  useEffect(() => {
    const target = pendingSpot.current;
    const viewport = scrollRef.current;
    if (continuous || !target || !viewport || sheetOpen || loading || page?.page !== target.page) return;
    const place = () => {
      const body = viewport.querySelector<HTMLElement>(".online-document");
      const spot = body && target.spot(body);
      if (!spot) return;
      const offset = spot.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      viewport.scrollTop += offset - coveredTop(viewport);
    };
    place();
    const done = () => { pendingSpot.current = null; viewport.removeEventListener("piep-asset-change", place); };
    if (assetsReady) { done(); return; }
    // 上の画像が届くあいだは、読者が触るまで送り先に合わせ直す。
    const inputs = ["touchstart", "wheel", "pointerdown", readerMove];
    viewport.addEventListener("piep-asset-change", place);
    for (const input of inputs) viewport.addEventListener(input, done, { passive: true });
    return () => {
      viewport.removeEventListener("piep-asset-change", place);
      for (const input of inputs) viewport.removeEventListener(input, done);
    };
  }, [continuous, page, html, pageIndex, sheetOpen, loading, assetsReady, spotRequest]);

  useEffect(() => {
    if (!textReady) return;
    if (offline && !offlineGeneration) return;
    let alive = true;
    void (async () => {
      try {
        if (!offline) {
          setOutline(openedWork.current?.document.outline ?? []);
          return;
        }
        const entries = await getOfflineOutline(work.id, offlineGeneration!);
        if (!alive) return;
        setOutline(entries);
      } catch (error) {
        if (!alive) return;
        setOutline([]);
        if (offline && offlineSnapshotChanged(error)) setRetry((current) => current + 1);
      }
    })();
    return () => { alive = false; };
  }, [offline, work.id, textReady, positionKey, sheetOpen, offlineGeneration]);

  useEffect(() => {
    if (sheet !== "info" || offline) return;
    let alive = true;
    void getPcWorkCollections(work.id).then((memberships) => { if (alive) setCollections(memberships); }).catch(() => {});
    return () => { alive = false; };
  }, [sheet, offline, work.id]);

  // ページの読み込みは、ページ・再試行・作品が変わったときだけ。読み方は読み込む時点のものを使う。
  const pageContext = useEffectEvent(() => ({ work, readPage }));
  useEffect(() => {
    const { work, readPage } = pageContext();
    if (!textReady || continuous) return;
    let cancelled = false;
    setLoading(true);
    setProblem(null);
    if (offline) { setOfflineGeneration(null); setOutline([]); }
    setImageResolutionDone(false);
    setAssetsReady(false);
    void (async () => {
      try {
        const next = await (offline ? getOfflinePage(work, pageIndex) : readPage(pageIndex));
        if (cancelled || !next) return;
        if (guidedPage.current) {
          guidedPage.current = false;
          if (pageIndex !== 0 && (pageIndex >= next.pageCount || next.page !== pageIndex)) {
            syncedPage.current = null;
            setPageIndex(0);
            return;
          }
        }
        const pageGeneration = "generation" in next && typeof next.generation === "string" ? next.generation : null;
        if (offline) {
          if (!pageGeneration) throw new Error("保存済み作品の版を確認できませんでした。もう一度読み込んでください");
          setOfflineGeneration(pageGeneration);
        }
        setPage(next);
        if (next.page !== pageIndex) setPageIndex(next.page);
        const clean = readerPageHtml(next);
        setHtml(clean);
        setLoading(false);
      } catch (error) {
        if (cancelled) return;
        if (guidedPage.current && pageIndex !== 0) {
          // 目安のページが今の版に無い。最初から読む。
          guidedPage.current = false;
          syncedPage.current = null;
          setPageIndex(0);
          return;
        }
        setProblem(pcErrorMessage(error));
        setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [work.id, pageIndex, retry, offline, textReady, positionKey, continuous]);

  // 画像は、そのページの本文が画面に入ってから埋める。ページごとに枠を作り直すので、読み込みの
  // 続きで一コマ待つだけでは、消える側の枠を埋めてしまい、移った先の画像が空のまま残った。
  const fillContext = useEffectEvent(() => ({ imageSource }));
  useEffect(() => {
    const viewport = scrollRef.current;
    if (continuous || loading || problem || !viewport || !page || page.page !== pageIndex) return;
    const { imageSource } = fillContext();
    const generation = "generation" in page && typeof page.generation === "string" ? page.generation : null;
    let cancelled = false;
    setImageResolutionDone(true);
    void fillDocumentImages({
      root: viewport,
      scroller: viewport,
      source: (assetId, width) => imageSource(assetId, width, generation),
      isCancelled: () => cancelled,
      isSnapshotChange: (error) => offline && offlineSnapshotChanged(error),
      onSnapshotChanged: () => {
        setPage(null);
        setHtml("");
        setOfflineGeneration(null);
        setImageResolutionDone(false);
        setAssetsReady(false);
        setLoading(true);
        setRetry((current) => current + 1);
      },
      onChange: () => viewport.dispatchEvent(new Event("piep-asset-change")),
    }).catch((error: unknown) => { if (!cancelled) setProblem(pcErrorMessage(error)); });
    return () => { cancelled = true; };
  }, [continuous, html, loading, offline, page, pageIndex, problem]);

  const goToPage = (next: number, edge: "start" | "end" = "start") => {
    if (!page || !Number.isSafeInteger(next)) return;
    if (peek.current) peek.current.touched = true;
    const target = Math.min(Math.max(next, 0), page.pageCount - 1);
    if (continuous) {
      continuousJump({ page: target });
      return;
    }
    if (target === pageIndex) {
      if (problem) retryReader();
      return;
    }
    setEnterDirection(behavior.motion === "slide" ? (target > pageIndex ? "next" : "prev") : null);
    pendingRestore.current = edge === "end" ? { page: target, ratio: 1 } : null;
    setPageIndex(target);
  };

  const openContentLink = (event: React.MouseEvent<HTMLDivElement>) => {
    const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[href]");
    if (!anchor || !event.currentTarget.contains(anchor)) return;
    event.preventDefault();
    const sourcePage = Number(anchor.dataset.page);
    if (anchor.classList.contains("jump-link") && Number.isSafeInteger(sourcePage) && sourcePage >= 1) {
      const target = page?.sourcePageStarts[sourcePage - 1];
      if (target !== undefined) goToPage(target);
      return;
    }
    const href = anchor.getAttribute("href");
    if (href && /^https?:\/\//i.test(href)) {
      void followContentLink(href, navigation).catch(() => setLinkProblem("リンクを開けませんでした"));
    }
  };

  /** ページの中の一か所へ送る。目次・しおり・検索で共通。 */
  const goToSpot = (target: number, spot: NonNullable<ContinuousTarget["spot"]>) => {
    setSheet(null);
    if (continuous) {
      continuousJump({ page: target, spot });
      return;
    }
    pendingRestore.current = null;
    pendingSpot.current = { page: target, spot };
    setPageIndex(target);
    setSpotRequest((count) => count + 1);
  };

  // 目次の page/index は転送後の読書ページと、そのページ内の h2 の順番。
  const jumpToOutline = (entry: PcOutlineEntry) => goToSpot(entry.page - 1, (body) => body.querySelectorAll("h2")[entry.index] ?? null);

  // しおりは版ごとに挟む。最新版の分は、作品が改稿されても残る。
  const { bookmarks, add: addBookmark, remove: removeBookmark, restore: restoreBookmark } = useBookmarks(localReadingKey(work), selectedVersion);
  const pickText = () => {
    if (!textSelection.on) setMarked({ text: "長押しで文字を選べます", undo: null });
    textSelection.toggle();
  };
  const [marked, setMarked] = useState<{ text: string; undo: (() => void) | null } | null>(null);
  useEffect(() => {
    if (!marked) return;
    const timer = window.setTimeout(() => setMarked(null), 5000);
    return () => window.clearTimeout(timer);
  }, [marked]);
  const canMark = !loading && !problem && page !== null;
  const markHere = () => {
    const viewport = scrollRef.current;
    if (!viewport || !canMark) return;
    const target = continuous ? latestPosition.current?.page ?? pageIndex : pageIndex;
    const body = viewport.querySelector<HTMLElement>(continuous ? `section[data-page="${target}"] .online-document` : ".online-document");
    if (!body) return;
    const anchor = currentAnchor(viewport, body, false, coveredTop(viewport)) ?? undefined;
    const where = pageCount > 1 ? `${target + 1}ページ` : progressLabel(progress, pageCount);
    if (bookmarks.some((bookmark) => bookmark.page === target + 1 && bookmark.anchor === anchor)) {
      setMarked({ text: "ここにはしおりを挟んであります", undo: null });
      return;
    }
    const excerpt = excerptAt(viewport, body, false, coveredTop(viewport));
    const added = addBookmark({ page: target + 1, top: 0, label: where, ...(anchor === undefined ? {} : { anchor }), ...(excerpt ? { excerpt } : {}) });
    setMarked({ text: `${where}にしおりを挟みました`, undo: () => removeBookmark(added.id) });
  };
  const deleteBookmark = (id: string) => {
    const gone = bookmarks.find((bookmark) => bookmark.id === id);
    removeBookmark(id);
    if (gone) setMarked({ text: "しおりを削除しました", undo: () => restoreBookmark(gone) });
  };
  const markedNotice = marked && <div className="reader-notice" role="status"><span>{marked.text}</span>{marked.undo && <button type="button" onClick={() => { marked.undo!(); setMarked(null); }}>取り消す</button>}</div>;
  const openBookmark = (bookmark: Bookmark) => goToSpot(Math.min(bookmark.page, pageCount) - 1, (body) => bookmark.anchor === undefined ? null : anchorMark(body, bookmark.anchor));

  const find = useReaderFind({ key: positionKey, pageCount: page?.pageCount ?? 0, active: sheet === "guide" && guideTab === "find", load: async (target) => (await loadSection(target))?.html ?? "" });
  // 語を変えて探し直したら、前の一致は指さない。
  const hit = chosenHit && find.hits.includes(chosenHit) ? chosenHit : null;
  useHitMarks(scrollRef, hit, find.term, continuous ? null : page?.page ?? null);
  const goToHit = (next: ReaderHit) => {
    const { term } = find;
    if (!peek.current) {
      flushContinuous.current?.();
      peek.current = { from: selectedVersion !== null ? null : heldRef.current ?? (hasLocalPosition(readingWork) ? localPosition(readingWork) : null), at: null, touched: false };
    } else Object.assign(peek.current, { at: null, touched: false });
    setHit(next);
    goToSpot(next.page, (body) => matchRanges(body, term)[next.index] ?? null);
  };

  /** 一致を見終えて、探す前に読んでいた所へ戻る。 */
  const returnFromHits = () => {
    const from = peek.current?.from;
    peek.current = null;
    setHit(null);
    if (!from) return;
    if (continuous) { continuousJump({ ...from, restored: true }); return; }
    pendingRestore.current = from;
    if (from.page === pageIndex) setRetry((current) => current + 1);
    else setPageIndex(from.page);
  };
  useEffect(() => {
    const viewport = scrollRef.current;
    const touch = () => { if (peek.current) peek.current.touched = true; };
    const moves = ["touchstart", "wheel", "pointerdown", readerMove];
    moves.forEach((name) => viewport?.addEventListener(name, touch, { passive: true }));
    return () => moves.forEach((name) => viewport?.removeEventListener(name, touch));
  });

  /** 作品全体に対する割合の位置へ移動する。 */
  const goToProgress = (value: number) => {
    if (peek.current) peek.current.touched = true;
    const count = page?.pageCount ?? 1;
    const scaled = Math.min(0.9999, Math.max(0, value)) * count;
    const targetPage = Math.floor(scaled);
    const ratio = scaled - targetPage;
    if (continuous) {
      continuousJump({ page: targetPage, ratio });
      return;
    }
    if (targetPage === pageIndex) {
      const viewport = scrollRef.current;
      if (viewport) {
        const { start, length } = readSpan(viewport);
        viewport.scrollTop = scaled > 0 ? start + ratio * length : 0;
      }
      return;
    }
    pendingRestore.current = { page: targetPage, ratio };
    setPageIndex(targetPage);
  };

  /** 一画面ぶん送る。ページの端に着いていれば次のページへ。タップ・スワイプ・キーで共通。 */
  const turn = (direction: 1 | -1) => {
    const viewport = scrollRef.current;
    if (!viewport || sheetOpen) return;
    if (!continuous && (loading || problem || !page)) return;
    if (behavior.bars === "auto") setBarsShown(false);
    const end = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const smooth = behavior.motion === "slide" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const from = stepGoal.current?.top ?? viewport.scrollTop;
    if ((direction > 0 && from < end - 2) || (direction < 0 && from > 2)) {
      const top = Math.min(end, Math.max(0, from + direction * stepHeight(viewport)));
      if (stepGoal.current) window.clearTimeout(stepGoal.current.timer);
      stepGoal.current = { top, timer: window.setTimeout(() => { stepGoal.current = null; }, 450) };
      viewport.dispatchEvent(new Event(readerMove));
      viewport.scrollTo({ top, behavior: smooth ? "smooth" : "instant" });
      return;
    }
    if (stepGoal.current) { window.clearTimeout(stepGoal.current.timer); stepGoal.current = null; }
    if (continuous || !page) return;
    const next = pageIndex + direction;
    if (next >= 0 && next < page.pageCount) goToPage(next, direction < 0 ? "end" : "start");
  };
  const turnRef = useRef(turn);
  turnRef.current = turn;

  useEffect(() => {
    const native = window as Window & { piepAndroidReader?: { setVolumeKeys: (enabled: boolean) => void }; piepAndroidVolumeKey?: (direction: number) => void };
    native.piepAndroidReader?.setVolumeKeys(behavior.volumeKeys);
    native.piepAndroidVolumeKey = (direction) => turnRef.current(direction > 0 ? 1 : -1);
    return () => {
      native.piepAndroidReader?.setVolumeKeys(false);
      delete native.piepAndroidVolumeKey;
    };
  }, [behavior.volumeKeys]);

  const finishHorizontalSwipe = (event: React.TouchEvent<HTMLElement>) => {
    const start = touchStart.current;
    touchStart.current = null;
    touching.current = false;
    if (textSelection.selecting() || !behavior.swipe || !start || event.changedTouches.length !== 1) return;
    const dx = event.changedTouches[0].clientX - start.x;
    const dy = event.changedTouches[0].clientY - start.y;
    if (Math.abs(dx) < 85 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    const forward = behavior.reverse ? dx > 0 : dx < 0;
    turn(forward ? 1 : -1);
  };

  const tapReader = (event: React.MouseEvent<HTMLElement>) => {
    if (textSelection.finish()) return;
    if (swallowClick.current) { swallowClick.current = false; return; }
    if ((event.target as Element).closest("a[href], button, input, summary, label, .reader-front")) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    // 右端の進み具合の上を押したときも、本文の面の中の場所で決める。
    const rect = (scrollRef.current ?? event.currentTarget).getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    let zone = 0;
    if (behavior.tap === "sides") zone = (x < 0.3 ? -1 : x > 0.7 ? 1 : 0) * (behavior.reverse ? -1 : 1);
    else if (behavior.tap === "updown") zone = y < 0.3 ? -1 : y > 0.7 ? 1 : 0;
    if (zone === 0) { setBarsShown((shown) => !shown); return; }
    turn(zone > 0 ? 1 : -1);
  };

  const changeType = (patch: Partial<ReaderType>) => {
    // 文字の設定が変わると高さが変わるので、読んでいた場所を覚えてから反映する。
    if (patch.fontSize !== undefined || patch.lineHeight !== undefined || patch.readerWidth !== undefined || patch.fontFamily !== undefined) capturePosition();
    onTypeChange(patch);
  };

  const changeBehavior = (patch: Partial<ReaderBehavior>) => {
    if (patch.layout && patch.layout !== behavior.layout) {
      const position = latestPosition.current;
      flushContinuous.current?.();
      if (position) {
        // 読み方を変えても同じ場所から続ける。
        pendingRestore.current = { page: position.page, ratio: position.ratio, line: position.line };
        syncedPage.current = position.page;
        setPageIndex(position.page);
      }
      setContinuousTarget(null);
      setEnterDirection(null);
    }
    onBehaviorChange(patch);
  };

  const loadSection = async (target: number): Promise<LoadedSection | null> => {
    const next = await (offline ? getOfflinePage(work, target) : readPage(target));
    if (!next) return null;
    const generation = "generation" in next && typeof next.generation === "string" ? next.generation : null;
    if (offline && !generation) throw new Error("保存済み作品の版を確認できませんでした。もう一度読み込んでください");
    return { page: next, html: readerPageHtml(next), generation };
  };

  const continuousInfo = (next: PcPage, generation: string | null) => {
    setPage((old) => old && old.pageCount === next.pageCount && old.page === currentPage.current ? old : { ...next, page: currentPage.current });
    if (offline && generation) setOfflineGeneration(generation);
    setLoading(false);
    setProblem(null);
  };

  const continuousPosition = (position: LivePosition) => {
    reportPosition(position);
    if (position.page !== currentPage.current) {
      currentPage.current = position.page;
      setPageIndex(position.page);
      setPage((old) => old ? { ...old, page: position.page } : old);
    }
  };

  const continuousCommit = (position: LivePosition) => {
    if (selectedVersion !== null || !positionKey || behindHeld(position.page, position.ratio, readingFinished(position.page, position.pageCount, position.atPageEnd))) return;
    saveLocalPosition(readingWork, { page: position.page, ratio: position.ratio, line: position.line });
    queueReadingWrite(position.page, position.ratio, position.pageCount, position.atPageEnd);
  };

  const rejectContinuousStart = (loaded: PcPage | null): boolean => {
    if (!guidedPage.current) return false;
    guidedPage.current = false;
    const start = currentPage.current;
    if (start !== 0 && (!loaded || start >= loaded.pageCount || loaded.page !== start)) {
      // 目安のページが今の版に無い。最初から読む。
      syncedPage.current = null;
      setPageIndex(0);
      continuousJump({ page: 0 });
      return true;
    }
    return false;
  };

  const pageCount = page?.pageCount ?? 1;
  const shownPage = page?.page ?? pageIndex;
  const pinned = behavior.bars === "pinned";
  const barsVisible = pinned || barsShown || (!continuous && (loading || Boolean(problem)));
  const multiPage = pageCount > 1;
  const showPager = !continuous && multiPage;
  const shownProgress = dragPosition ?? progress;
  const percentLabel = progressLabel(shownProgress, pageCount);
  const dragPage = Math.min(pageCount - 1, Math.floor(Math.min(0.9999, shownProgress) * pageCount));
  const statusLabel = !continuous && multiPage && !(showPager && behavior.pageButtons === "always") ? `${(dragPosition === null ? shownPage : dragPage) + 1} / ${pageCount}` : null;
  const titleBlock = <><h1 ref={readerTitleRef} className={readerTitleExpanded ? "reader-work-title expanded" : "reader-work-title"}>{readingWork.title}</h1>{readerTitleOverflow && <button className="reader-title-toggle" onClick={() => setReaderTitleExpanded((expanded) => !expanded)} aria-expanded={readerTitleExpanded}>{readerTitleExpanded ? "タイトルを短く表示" : "タイトルをすべて表示"}</button>}<div className="reader-rule" /></>;
  /** 扉の「読む」。途中まで読んだ作品は続きの位置へ、ほかは本文の始まりへ送る。 */
  const startReading = () => {
    const kept = heldRef.current;
    setHeld(null);
    const viewport = scrollRef.current;
    if (kept && (kept.page > 0 || kept.ratio > 0)) {
      if (continuous) { continuousJump({ ...kept, page: Math.min(kept.page, pageCount - 1), restored: true }); return; }
      if (kept.page === pageIndex) {
        if (viewport) viewport.scrollTop = savedTop(viewport, kept);
        return;
      }
      pendingRestore.current = kept;
      syncedPage.current = kept.page;
      setPageIndex(Math.min(kept.page, pageCount - 1));
      return;
    }
    viewport?.scrollTo({ top: bodyStart(viewport), behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  };
  const front = selectedVersion === null
    ? <><WorkFront work={readingWork} metadata={sourceMetadata} snapshot={snapshot} resuming={held !== null} onRead={startReading} onSaved={onSaved} onRemoved={() => { onSaved?.(); onBack(); }} /></>
    : titleBlock;
  // 本文が届く前から扉を見せる。続きの位置から開く作品では、扉が一瞬だけ見えて消えないよう待つ。
  const frontFirst = front && pageIndex === 0 && opening !== "body" && (opening === "front" || (!hasLocalPosition(work) && startPage === undefined));
  const readerError = problem && <div className="reader-error" role="alert"><p>{problem}</p><button onClick={retryReader}>もう一度読み込む</button><small>下へ引いても読み込み直せます</small></div>;
  const dragLabel = multiPage && !continuous ? `${percentLabel}・${dragPage + 1} / ${pageCount}` : percentLabel;
  const continuation = <ReaderContinuation work={readingWork} />;
  const openSheet = (next: NonNullable<typeof sheet>, event: React.MouseEvent<HTMLElement>) => {
    sheetTrigger.current = event.currentTarget;
    setSheet(next);
  };

  return <div className={`reader-screen reader-theme--${readerTheme} ${pinned ? "reader-bars--pinned" : "reader-bars--auto"}`} data-bars={barsVisible ? "shown" : "hidden"} data-pager={showPager && behavior.pageButtons === "menu" ? "menu" : undefined}>
    <span className="reader-safe-top" aria-hidden="true" />
    <header className="reader-toolbar" aria-hidden={sheetOpen} inert={sheetOpen}>
      <button className="reader-icon-button" onClick={onBack} aria-label={backLabel}><Icons.navigateUp aria-hidden="true" /></button>
      <span className="reader-toolbar-title">{selectedVersion !== null ? `第${selectedVersion}版・${readingWork.title}` : readingWork.title}</span>
      {/* 指の長押しでは文字を選ばない。押した間だけ選べて、コピーするか本文を押すと読書へ戻る。 */}
      <button type="button" className="reader-icon-button" aria-pressed={textSelection.on} aria-label="文字を選ぶ" title="文字を選ぶ" onClick={pickText}><Icons.selectText aria-hidden="true" /></button>
    </header>
    <div className="reader-toasts" aria-hidden={sheetOpen} inert={sheetOpen}>
      {sheet !== "guide" && markedNotice}
      {message && sheet !== "info" && <div className="reader-notice" role="status"><span>{message}</span><button type="button" onClick={() => { setLinkProblem(null); dismissSave(); }} aria-label="閉じる"><Icons.cancel aria-hidden="true" /></button></div>}
      {remoteOffer && <div className="reader-notice reader-sync-offer" role="status"><span>{remoteOffer.guide ? "別の版を" : "別の端末で"} {remoteOffer.page + 1}ページまで読んでいます</span><button onClick={acceptRemote}>そこへ移動</button><button onClick={dismissRemote}>閉じる</button></div>}
      {reopenLatest && <div className="reader-notice" role="status"><button type="button" onClick={() => {
        setReopenLatest(false);
        if (selectedVersion !== null) navigation.replace({ reader: { kind: "online", work } });
        else {
          flushContinuous.current?.();
          sendQueuedWrite();
          openedWork.current = null;
          setDetailWork(null);
          setPage(null);
          setProblem(null);
          setLoading(true);
          setOpenRetry((current) => current + 1);
        }
      }}>最新版を確認</button></div>}
    </div>
    <div className="reader-body" ref={bodyRef} aria-hidden={sheetOpen} inert={sheetOpen}>
      <PullIndicator {...retryPull} />
    <main className="reader-scroll" ref={scrollRef} key={continuous ? "continuous" : page?.page ?? pageIndex} tabIndex={0} aria-label="本文。Page Up、Page Down、左右矢印、Spaceで移動" onClick={tapReader} {...textSelection.handlers} onContextMenu={(event) => { if (!textSelection.selecting()) event.preventDefault(); }} onKeyDown={(event) => {
      const direction = readerKeyDirection(event);
      if (!direction || sheetOpen) return;
      event.preventDefault();
      keyboardPageChange.current = !continuous;
      turn(direction);
    }} onTouchStart={(event) => {
      touching.current = true;
      if (event.touches.length === 1) touchStart.current = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    }} onTouchMove={() => { if (!textSelection.selecting() && behavior.bars === "auto" && barsShown) setBarsShown(false); }} onTouchEnd={finishHorizontalSwipe}><article className={`reading-paper online-paper${!continuous && enterDirection ? ` reader-enter--${enterDirection}` : ""}`} style={{ fontFamily: READER_FONTS[fontFamily].family, maxWidth: `${readerWidth}px`, fontSize: `${fontSize}px`, lineHeight, userSelect: textSelection.enabled ? "text" : "none", WebkitUserSelect: textSelection.enabled ? "text" : "none" }}>
      {continuous
        ? textReady ? <ContinuousDocument key={`${positionKey}:${retry}`} viewportRef={scrollRef} load={loadSection} imageSource={imageSource} isSnapshotChange={(error) => offline && offlineSnapshotChanged(error)} onSnapshotChanged={() => setRetry((current) => current + 1)} start={continuousStart} target={continuousTarget} typeKey={`${fontSize}:${lineHeight}:${readerWidth}:${fontFamily}`} header={front} continuation={continuation} onInfo={continuousInfo} onPosition={continuousPosition} onCommit={continuousCommit} onLink={openContentLink} onStartRejected={rejectContinuousStart} flushRef={flushContinuous} /> : readerError || <p>本文を読み込んでいます…</p>
        : <>
          {(page ? page.page === 0 : frontFirst) && front}
          {page && <div className="online-document" onClick={openContentLink} dangerouslySetInnerHTML={{ __html: html }} />}
          {loading && !page ? <p>本文を読み込んでいます…</p> : readerError}
          {page && page.page === pageCount - 1 && continuation}
        </>}
    </article></main>
    <ReaderRail progress={shownProgress} interactive={barsVisible && !loading && !problem} label={dragLabel} onPreview={setDragPosition} onCommit={(value) => { goToProgress(value); setDragPosition(null); }} onTap={tapReader} />
    </div>
    <div className="reader-bottom" aria-hidden={sheetOpen} inert={sheetOpen}>
      {hit && <div className="reader-hit-bar" role="group" aria-label="本文内検索の結果">
        <span>{find.hits.indexOf(hit) + 1} / {formatNumber(find.hits.length)}件</span>
        <button type="button" className="reader-icon-button" aria-label="前の一致へ" disabled={find.hits.indexOf(hit) <= 0} onClick={() => goToHit(stepHit(find.hits, hit, -1))}><Icons.up aria-hidden="true" /></button>
        <button type="button" className="reader-icon-button" aria-label="次の一致へ" disabled={find.hits.indexOf(hit) >= find.hits.length - 1} onClick={() => goToHit(stepHit(find.hits, hit, 1))}><Icons.down aria-hidden="true" /></button>
        {peek.current?.from && <button type="button" className="reader-hit-return" onClick={returnFromHits}>元の所へ</button>}
        <button type="button" className="reader-icon-button" aria-label="検索を終える" onClick={() => setHit(null)}><Icons.cancel aria-hidden="true" /></button>
      </div>}
      <div className="reader-panel" aria-hidden={!barsVisible} inert={!barsVisible}>
        {/* 読みながら触るものを一行に。字の説明は付けず、印だけを親指の届く下に置く。進み具合の棒は右端の縦の列。 */}
        <div className="reader-progress-row">
          <span className="reader-progress-label">{percentLabel}{statusLabel && <small>{statusLabel}</small>}</span>
          <div className="reader-actions">
            <button type="button" className="reader-icon-button" onClick={(event) => openSheet("guide", event)} aria-label="目次・しおり・検索" title="目次・しおり・検索"><Icons.tableOfContents aria-hidden="true" /></button>
            <button type="button" className="reader-icon-button" disabled={!canMark} onClick={markHere} aria-label="しおりを挟む" title="しおりを挟む"><Icons.saveSearch aria-hidden="true" /></button>
            <button type="button" className="reader-icon-button" onClick={(event) => openSheet("type", event)} aria-label="文字とページ送りの設定" title="表示"><Icons.textSettings aria-hidden="true" /></button>
            <button type="button" className="reader-icon-button" onClick={(event) => { setInfoTab("info"); openSheet("info", event); }} aria-label="作品情報" title="作品情報"><Icons.workDetail aria-hidden="true" /></button>
            <WorkFavoriteButton work={readingWork} className="reader-icon-button" readOnly={offline} />
          </div>
        </div>
        {showPager && behavior.pageButtons === "menu" && <ReaderPager page={shownPage} pageCount={pageCount} disabled={loading} onChange={goToPage} />}
      </div>
      {showPager && behavior.pageButtons === "always" && <div className="reader-pagebar"><ReaderPager page={shownPage} pageCount={pageCount} disabled={loading} onChange={goToPage} /></div>}
      <div className="reader-status" aria-live="off"><span>{statusLabel ?? ""}</span><span>{percentLabel}</span></div>
    </div>
    {sheet === "type" && <div className="reader-sheet-layer reader-sheet-layer--clear">
      <button className="reader-sheet-scrim" type="button" onClick={() => setSheet(null)} aria-label="設定を閉じる" />
      <aside className="reader-sheet reader-type-sheet" role="dialog" aria-modal="true" aria-label="文字とページ送りの設定">
        <span className="reader-sheet-grab" aria-hidden="true" />
        <header className="reader-sheet-header">
          <div className="reader-sheet-tabs" role="tablist" aria-label="設定の種類">
            <button type="button" role="tab" aria-selected={typeTab === "type"} onClick={() => setTypeTab("type")}>文字と色</button>
            <button type="button" role="tab" aria-selected={typeTab === "turn"} onClick={() => setTypeTab("turn")}>ページ送り</button>
          </div>
          <button type="button" className="reader-icon-button" onClick={() => setSheet(null)} aria-label="閉じる"><Icons.cancel aria-hidden="true" /></button>
        </header>
        <div className="reader-sheet-body">{typeTab === "type" ? <ReaderTypeControls value={type} onChange={changeType} /> : <ReaderBehaviorControls value={behavior} onChange={changeBehavior} />}</div>
      </aside>
    </div>}
    {sheet === "guide" && <ReaderGuideSheet tab={guideTab} onTabChange={setGuideTab} onClose={() => setSheet(null)} outline={outline} currentPage={pageIndex} pageCount={pageCount} onOutline={jumpToOutline} bookmarks={bookmarks} canMark={canMark} onMark={markHere} onBookmark={openBookmark} onRemoveBookmark={deleteBookmark} notice={markedNotice} find={find} current={hit} onHit={goToHit} />}
    {sheet === "info" && <ReaderInfoSheet versions={sourceMetadata?.versions ?? []} selectedVersion={selectedVersion} latestEdited={sourceMetadata?.work.edited ?? false} onVersion={(version) => navigation.replace({ reader: { kind: "online", work, ...(version === null ? {} : { version }) } })} tab={infoTab} onTabChange={setInfoTab} onClose={() => setSheet(null)} work={readingWork} isEdited={detailWork?.edited ?? false} offline={offline} offlineAuthorCover={offlineAuthorCover} snapshotGeneration={snapshotGeneration} currentPage={pageIndex} pageCount={pageCount} progress={progress} collections={collections} saving={saving} saveMessage={saveMessage} saved={saved} onSave={() => void save()} />}
  </div>;
}
