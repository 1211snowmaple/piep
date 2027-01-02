import { isLinePlace, type LinePlace } from "@shared/readerAnchor";
import { SHELF_WORK_ID } from "@/services/shelfApi";

/**
 * この画面の組み方で同じ行に戻れるよう、行の目印とスクロール位置を端末内に持つ。
 * 棚は端末間で共有するページ・割合・読了を持つ。端末内に位置がないときと、
 * ほかの端末の読みかけの位置が新しいときは、棚の位置から開く。
 */
const POSITION_PREFIX = "piep.reader-position.";
const POSITION_CHANGE_EVENT = "piep:reading-position-change";

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export interface ReadingPosition {
  page: number;
  /**
   * 読み始めからの距離。横書きなら下向き、縦書きなら右から左向きに測る。
   * どちらで測ったかは `mode` が持つ。
   */
  top: number;
  /**
   * 何行目にいたか。組み方に依らないので、文字サイズや行間を変えても同じ
   * ところへ戻れる。無いときは `top` に落とす（古い記録と、行の目印が
   * 一つも無い本文のため）。
   */
  anchor?: number;
  /** 横書きで、`anchor` の行や挿絵のどこまで読んでいたか。大きな挿絵の途中で閉じても、同じ所から続けられる。 */
  line?: LinePlace;
  /**
   * `top` をどちらの組み方で測ったか。縦書きと横書きでは距離の意味が違うので、
   * 組み方を変えたあとの `top` は当てにしない。
   */
  mode?: "horizontal" | "vertical";
  /** 書いた時刻（ミリ秒）。棚にほかの端末が書いた位置と、どちらが新しいかを比べる。 */
  at?: number;
}

/**
 * 読書位置を憶える作品。棚の作品は UUID、ブラウザーのプレビューの見本は "101" のような数字の文字列。
 */
type ReadingWorkKey = string;

const PREVIEW_WORK_ID = /^[1-9][0-9]*$/;

function validKey(workId: ReadingWorkKey): boolean {
  // 棚の鍵は小文字にそろえたものだけ。大文字と小文字で同じ作品の位置が二つに割れない。
  return (SHELF_WORK_ID.test(workId) && workId === workId.toLowerCase()) || PREVIEW_WORK_ID.test(workId);
}

function keyFor(workId: ReadingWorkKey, version: number | null): string {
  return `${POSITION_PREFIX}${workId}.${version ?? "current"}`;
}

function normalizePosition(page: unknown, top: unknown, anchor?: unknown, mode?: unknown, at?: unknown, line?: unknown): ReadingPosition | null {
  const normalizedPage = Number(page);
  const normalizedTop = Number(top);
  if (!Number.isSafeInteger(normalizedPage) || normalizedPage < 1) return null;
  if (!Number.isFinite(normalizedTop) || normalizedTop < 0) return null;
  const normalizedAnchor = Number(anchor);
  const position: ReadingPosition = { page: normalizedPage, top: normalizedTop };
  if (anchor !== undefined && Number.isSafeInteger(normalizedAnchor) && normalizedAnchor >= 0) {
    position.anchor = normalizedAnchor;
  }
  if (isLinePlace(line)) position.line = { index: line.index, ratio: line.ratio, past: line.past };
  if (mode === "horizontal" || mode === "vertical") position.mode = mode;
  if (typeof at === "number" && Number.isSafeInteger(at) && at > 0) position.at = at;
  return position;
}

/** 保存済みの端末内の位置は、数値だけの記録もページ1の距離として読む。 */
function parsePosition(raw: string | null): ReadingPosition | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "number" || typeof parsed === "string") return normalizePosition(1, parsed);
    if (parsed && typeof parsed === "object") {
      const value = parsed as { page?: unknown; top?: unknown; anchor?: unknown; mode?: unknown; at?: unknown; line?: unknown };
      return normalizePosition(value.page, value.top, value.anchor, value.mode, value.at, value.line);
    }
  } catch {
    return normalizePosition(1, raw);
  }
  return null;
}

function isPartRead(position: ReadingPosition | null): boolean {
  return Boolean(position && (position.page > 1 || position.top > 0));
}

function announcePositionChange(): void {
  try { window.dispatchEvent(new Event(POSITION_CHANGE_EVENT)); } catch { /* ブラウザーのイベントの送り先がない。 */ }
}

export function readReadingPosition(workId: ReadingWorkKey, version: number | null): ReadingPosition | null {
  if (!validKey(workId)) return null;
  const key = keyFor(workId, version);
  try {
    return parsePosition(storage()?.getItem(key) ?? null);
  } catch {
    return null;
  }
}

/** 読書画面と棚の両方が読む、唯一の形式を書く。 */
export function writeReadingPosition(workId: ReadingWorkKey, version: number | null, position: ReadingPosition): void {
  if (!validKey(workId)) return;
  const normalized = normalizePosition(position.page, position.top, position.anchor, position.mode, Date.now(), position.line);
  const store = storage();
  if (!normalized || !store) return;
  const key = keyFor(workId, version);
  try {
    const wasPartRead = isPartRead(parsePosition(store.getItem(key)));
    store.setItem(key, JSON.stringify(normalized));
    if (wasPartRead !== isPartRead(normalized)) announcePositionChange();
  } catch {
    // ストレージが塞がれたり満杯でも、読むことは続けられる必要がある。
  }
}

/** 作品が棚に入る・出るときに、常駐するサイドバーへ知らせる。 */
export function subscribeReadingPositions(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(POSITION_CHANGE_EVENT, listener);
  return () => window.removeEventListener(POSITION_CHANGE_EVENT, listener);
}

/**
 * 読み終えた1つを、読みかけの棚から降ろす。
 *
 * 位置を消す口が「作品を消したとき」しか無かったので、最後まで読んだ本も
 * 棚に残り続けていた。棚は読みかけを並べる場所であって、履歴ではない。
 */
export function clearReadingPosition(workId: ReadingWorkKey, version: number | null): void {
  const store = storage();
  if (!store || !validKey(workId)) return;
  const key = keyFor(workId, version);
  try {
    const wasPartRead = isPartRead(parsePosition(store.getItem(key)));
    store.removeItem(key);
    if (wasPartRead) announcePositionChange();
  } catch {
    // 消せなくても読書は続く。
  }
}

/** 「読みかけから外す」ときに、この端末に記録した作品の全版の位置を消す。 */
export function forgetReadingPositions(workId: ReadingWorkKey): void {
  const store = storage();
  if (!store) return;
  const prefix = `${POSITION_PREFIX}${workId}.`;
  const doomed: string[] = [];
  for (let index = 0; index < store.length; index += 1) {
    const key = store.key(index);
    if (key && key.startsWith(prefix)) doomed.push(key);
  }
  doomed.forEach((key) => store.removeItem(key));
  if (doomed.length) announcePositionChange();
}
