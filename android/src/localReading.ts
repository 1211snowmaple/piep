import { invoke, isTauri } from "@tauri-apps/api/core";
import { sameReadingScope, type PcWork, type ReadingScope } from "./pcApi";
import type { LinePlace } from "@shared/readerAnchor";
import { minimumReadProgress } from "./workText";
import { readingSyncEnabled } from "./readingSync";
import { connectedShelf } from "./shelf";

/**
 * 端末での読書の記録。Rust 側の SQLite の `readings` に置く。
 *
 * 読書画面は位置を同期して読む必要があるので、開く前に `loadLocalReading` で
 * 記録を手元へ読み込む。書き込みは画面の控えを先に変え、`reading_local_put` が成功した時点で
 * SQLite に確定する。書けなかった記録は次回の書き込みか画面を離れるときに再試行する。
 */

/**
 * 端末で読んでいた場所。`line` は本文の何行目かで、字の大きさ・画面の幅・挿絵の届き具合が
 * 変わっても同じ行を指す。ほかの端末から来た位置は割合しか無い。
 */
export type SavedPosition = { page: number; ratio: number; line?: LinePlace };

type ReadingKey = { scope: ReadingScope; workId: string };

export interface LocalReading {
  key: ReadingKey;
  /** 位置が指す保存版と編集。 */
  snapshotId: string;
  editId: string | null;
  page: number;
  position: SavedPosition | null;
  /** 0 から 1。 */
  progress: number;
  finished: boolean;
  /** 「続きを読む」に並べるか。開いただけの作品は並べない。 */
  shelved: boolean;
  /** この端末で最後に読み進めた時刻。0 はまだ読み進めていない。 */
  readAt: number;
  work: PcWork | null;
}

export interface RecentWork {
  work: PcWork;
  at: number;
  progress: number;
  finished: boolean;
}

export type WorkIdentity = Pick<PcWork, "readingScope" | "id" | "snapshotId" | "editId">;

const shelfChanged = "piep:recent-reading-changed";
const shelfLimit = 120;
const shelfNoticeMs = 4000;

const cache = new Map<string, LocalReading>();
const loading = new Map<string, Promise<void>>();
// 読み込めなかった作品。記録なしとして開き、画面を止めない。
const unreadable = new Set<string>();
const queued = new Map<string, LocalReading>();
let flushing: Promise<void> | null = null;
let currentScope: ReadingScope | null = null;
let shelfNoticeAt = 0;
let shelfTimer: number | undefined;
const lastShelves = new Map<boolean, RecentWork[]>();

const keyOf = ({ scope: { libraryId, subjectId }, workId }: ReadingKey) => `${libraryId}/${subjectId}/${workId}`;
const workKey = (row: LocalReading) => keyOf(row.key);
const identityOf = (work: WorkIdentity): ReadingKey => ({ scope: work.readingScope, workId: work.id });
export const localReadingKey = (work: WorkIdentity): string => keyOf(identityOf(work));

function sameRevision(row: LocalReading, work: WorkIdentity): boolean {
  return row.snapshotId === work.snapshotId && row.editId === work.editId;
}

/** 今の本文の記録。版が違う記録は、別の本文のものなので使わない。 */
function current(work: WorkIdentity): LocalReading | null {
  const row = cache.get(localReadingKey(work));
  return row && sameRevision(row, work) ? row : null;
}

/** 書き換える行。版が変わっていたら、前の版の位置と時刻を引き継がない。 */
function editable(work: WorkIdentity): LocalReading {
  const row = cache.get(localReadingKey(work));
  if (row && sameRevision(row, work)) return { ...row };
  return {
    key: identityOf(work),
    snapshotId: work.snapshotId,
    editId: work.editId,
    page: 0,
    position: null,
    progress: row?.progress ?? 0,
    finished: row?.finished ?? false,
    shelved: row?.shelved ?? false,
    readAt: 0,
    work: row?.work ?? null,
  };
}

function noticeShelf(immediate: boolean): void {
  window.clearTimeout(shelfTimer);
  const wait = immediate ? 0 : shelfNoticeMs - (Date.now() - shelfNoticeAt);
  const notify = () => { shelfNoticeAt = Date.now(); window.dispatchEvent(new CustomEvent(shelfChanged)); };
  if (wait <= 0) notify();
  else shelfTimer = window.setTimeout(notify, wait);
}

function flush(): Promise<void> {
  if (flushing) return flushing;
  flushing = (async () => {
    while (queued.size) {
      const batch = [...queued.values()];
      queued.clear();
      let failed = false;
      for (const reading of batch) {
        try { await invoke<void>("reading_local_put", { reading }); }
        catch {
          // 書けなかった記録は、次に書くときにもう一度送る。新しい記録が来ていればそちらを送る。
          // 一件で止めず、同じまとまりのほかの記録も送る（止めると、取り出した残りを捨てる）。
          if (!queued.has(workKey(reading))) queued.set(workKey(reading), reading);
          failed = true;
        }
      }
      // 書けなかった記録を同じ流れで送り直し続けない。次に書くときか、画面を離れるときに送る。
      if (failed) return;
    }
  })().finally(() => { flushing = null; });
  return flushing;
}

function store(row: LocalReading, shelfMoved: boolean, shelfNow = false): void {
  cache.set(workKey(row), row);
  if (!isTauri()) return;
  queued.set(workKey(row), row);
  void flush().then(() => { if (shelfMoved) noticeShelf(shelfNow); });
}

/** 書きかけの記録を送り終えるまで待つ。画面を閉じるときとアプリを離れるときに呼ぶ。 */
export async function flushLocalReading(): Promise<void> {
  // 送りかけの流れが残した記録（書けなかったもの、待つあいだに来たもの）も送り終える。
  if (flushing) await flushing;
  if (queued.size) await flush();
}

export function isLocalReadingLoaded(work: WorkIdentity): boolean {
  const key = localReadingKey(work);
  return cache.has(key) || unreadable.has(key) || !isTauri();
}

/** 作品を開く前に記録を読み込む。 */
export function loadLocalReading(work: WorkIdentity): Promise<void> {
  const key = localReadingKey(work);
  if (cache.has(key) || !isTauri()) return Promise.resolve();
  const inFlight = loading.get(key);
  if (inFlight) return inFlight;
  const task = (async () => {
    let row: LocalReading | null = null;
    try { row = await invoke<LocalReading | null>("reading_local_get", { key: identityOf(work) }); }
    catch { unreadable.add(key); return; }
    // 送りかけの記録があれば、そちらのほうが新しい。
    unreadable.delete(key);
    if (!cache.has(key)) cache.set(key, row ?? editable(work));
  })().finally(() => loading.delete(key));
  loading.set(key, task);
  return task;
}

export function localPage(work: WorkIdentity): number {
  return current(work)?.page ?? 0;
}

export function localPosition(work: WorkIdentity): SavedPosition | null {
  return current(work)?.position ?? null;
}

export function localReadingTime(work: WorkIdentity): number {
  return current(work)?.readAt ?? 0;
}

/** この端末で読み終えた作品か。版が替わっても、読み終えた印は残る。 */
export function localFinished(work: WorkIdentity): boolean {
  return cache.get(localReadingKey(work))?.finished ?? false;
}

/** 詳細画面の「続きを読む」のため。開いただけのものと読み終えたものは続きとして扱わない。 */
export function hasLocalPosition(work: WorkIdentity): boolean {
  const saved = localFinished(work) ? null : localPosition(work);
  return saved !== null && (saved.page > 0 || partRead(saved.ratio));
}

export function saveLocalPage(work: WorkIdentity, page: number): void {
  const row = editable(work);
  if (row.page === page && cache.has(localReadingKey(work))) return;
  store({ ...row, page }, false);
}

export function saveLocalPosition(work: WorkIdentity, position: SavedPosition): void {
  store({ ...editable(work), page: position.page, position }, false);
}

/** 読み進めた時刻を残す。サーバーの位置と比べるときに使う。 */
export function markLocalReading(work: WorkIdentity, time: number): void {
  store({ ...editable(work), readAt: time }, true);
}

/** サーバーの位置で開いたとき。位置と時刻を一緒に書かないと、次に開いたとき古い位置を最新と扱う。 */
export function adoptLocalPosition(work: PcWork, position: SavedPosition, time: number, progress: number, restart?: "finished" | "cleared"): void {
  const row = editable(work);
  // 端末の印もほかの端末にそろえる。読了の印を残すと、読み直している作品が次から先頭で開く。
  // 一覧には、ほかの端末で少しでも読んだ作品が並ぶ。開いただけで消えないよう、1% に足りない位置も 1% と数える。
  const shown = position.page > 0 || position.ratio > 0 ? Math.max(progress, minimumReadProgress) : progress;
  const status = restart
    ? { finished: restart === "finished", shelved: restart === "finished", progress: restart === "finished" ? 1 : 0 }
    : { finished: false, shelved: partRead(shown) || (row.shelved && !row.finished), progress: shown };
  store({ ...row, page: position.page, position, readAt: time, work, ...status }, true);
}

/** 読書画面で 1% 以上と出る作品だけを棚に載せる（`readingPercent` と同じ境目）。 */
const partRead = (progress: number) => progress >= minimumReadProgress;

/**
 * 「続きを読む」の材料。つながらない間も出せるよう、この端末で読んだ作品を表示に要る情報ごと覚える。開いただけでは棚に並べない。
 */
export function rememberReading(work: PcWork, progress: number, finished: boolean): void {
  const row = editable(work);
  // 頭へ戻した作品は棚から降ろす。読み進めればまた並ぶ。
  const shelved = finished || partRead(progress);
  const joined = shelved !== row.shelved || finished !== row.finished;
  store({ ...row, progress: Math.min(1, Math.max(0, progress)), finished, shelved, work }, shelved || row.shelved, joined);
}

/** 「続きを読む」に並んでいて、読み終えていない作品か。 */
export function isShelvedReading(work: WorkIdentity): boolean {
  const row = cache.get(localReadingKey(work));
  return row !== undefined && row.shelved && !row.finished;
}

/** 端末の記録を頭へ戻し、「続きを読む」から降ろす。 */
export function clearLocalReading(work: PcWork): void {
  store({ ...editable(work), page: 0, position: null, progress: 0, finished: false, shelved: false, readAt: Date.now(), work }, true, true);
}

/** 「続きを読む」に出す棚と利用者を切り替える。 */
export function setReadingScope(scope: ReadingScope | null): void {
  if (sameReadingScope(scope, currentScope)) return;
  currentScope = scope ? { libraryId: scope.libraryId, subjectId: scope.subjectId } : null;
  lastShelves.clear();
  noticeShelf(true);
}

export function readingScope(): ReadingScope | null {
  return currentScope;
}

export const shelfChangedEvent = shelfChanged;

/** 前に読み込んだ棚。画面を開き直したとき、読み込みを待たずに同じ棚を出す。 */
export function cachedShelf(finished = false): RecentWork[] {
  return lastShelves.get(finished) ?? [];
}

const syncedShelf = (scope: ReadingScope) => {
  const connected = connectedShelf();
  return readingSyncEnabled() && connected && sameReadingScope(scope, connected) ? connected : null;
};

export interface ReadingMark {
  workId: string;
  snapshotId: string;
  editId: string | null;
  /** ほかの端末だけで読んだ作品は、割合が分からないので null。 */
  progress: number | null;
  finished: boolean;
  readAt: number;
}

/** 一覧のカードに出す印。棚の一覧と同じ記録から、件数で切らずに全部を返す。読めなければ null。 */
export async function loadReadingMarks(): Promise<ReadingMark[] | null> {
  const scope = currentScope;
  if (!scope || !isTauri()) return [];
  await flushLocalReading();
  try {
    const rows = await invoke<ReadingMark[] | null>("reading_local_marks", { scope, syncedScope: syncedShelf(scope) });
    return scope === currentScope ? (rows ?? []).filter((row) => row.finished || row.progress === null || partRead(row.progress)) : null;
  } catch { return null; }
}

/** 読み終えたものを除いた「続きを読む」。新しく読んだ順。 */
export async function loadShelf(finished = false): Promise<RecentWork[]> {
  const scope = currentScope;
  if (!scope || !isTauri()) return [];
  await flushLocalReading();
  if (scope !== currentScope) return [];
  const syncedScope = syncedShelf(scope);
  try {
    const rows = await invoke<LocalReading[]>("reading_local_shelf", { scope, limit: finished ? 200 : shelfLimit, finished, syncedScope });
    if (scope !== currentScope || (syncedScope && (connectedShelf() !== syncedScope || !readingSyncEnabled()))) return [];
    // 棚の一覧用に写した読了は、端末内の本文を開くための位置に混ぜない。
    if (!syncedScope) for (const row of rows) if (!cache.has(workKey(row))) cache.set(workKey(row), row);
    const items = rows.filter((row) => row.work && row.finished === finished && (finished || partRead(row.progress))).map((row) => ({ work: row.work!, at: row.readAt, progress: row.progress, finished: row.finished }));
    lastShelves.set(finished, items);
    return items;
  } catch { return scope === currentScope ? cachedShelf(finished) : []; }
}
