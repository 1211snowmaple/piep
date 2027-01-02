import { invoke, isTauri } from "@tauri-apps/api/core";
import type { MobileReading, MobileReadingLocation } from "@shared/mobileApi";
import type { SharedLine } from "@shared/readerAnchor";
import { sameReadingScope, type PcWork, type ReadingScope } from "./pcApi";
import { connectedShelf, type OpenedShelfWork } from "./shelf";

/** 読む画面が溜めておく、次に書く位置。 */
export interface ReadingWrite {
  scope: ReadingScope;
  work: string;
  view: OpenedShelfWork["view"];
  page: number;
  position: number;
  /** 画面の上端にあった行。 */
  line?: SharedLine | null;
  finished: boolean;
}

export interface RemoteStart {
  page: number;
  ratio: number;
  /** 画面の上端にあった行。あれば割合より先に使う。 */
  line?: SharedLine;
  // 版が違う位置はページ数だけの目安。超えていたら最初から読む。
  guide: boolean;
  deviceTime: number;
  /** ほかの端末で読み終えたか、読書中から外した。頭から読む。 */
  restart?: "finished" | "cleared";
}

const settingKey = "piep.android.readingSync";
export const readingSyncChangedEvent = "piep:reading-sync-changed";

export function readingSyncEnabled(): boolean {
  try { return window.localStorage.getItem(settingKey) !== "off"; } catch { return true; }
}

export function setReadingSyncEnabled(enabled: boolean): void {
  try { window.localStorage.setItem(settingKey, enabled ? "on" : "off"); } catch { /* ストレージが使えなくても続ける。 */ }
  window.dispatchEvent(new Event(readingSyncChangedEvent));
}

const active = () => isTauri() && readingSyncEnabled();
type ShelfScope = NonNullable<ReturnType<typeof connectedShelf>>;

let running: Promise<void> | null = null;
let runningScope: ShelfScope | null = null;
let sendAgain = false;
let lastFinished: { scope: ShelfScope; time: number } | null = null;

function run(shelf: ShelfScope): Promise<void> {
  // 圏外でも読書は続く。届かなかった位置は端末に残り、次の同期で送られる。
  const current = (async () => {
    let scope: ShelfScope | null = shelf;
    do {
      sendAgain = false;
      runningScope = scope;
      try {
        await invoke<void>("pc_reading_sync", { scope });
        if (active() && connectedShelf() === scope) window.dispatchEvent(new Event(readingSyncChangedEvent));
      } catch { /* 読書を止めない。次の同期でやり直す。 */ }
      lastFinished = { scope, time: Date.now() };
      // 同時に届いた保存・画面終了の知らせは一回にまとめる。別々の
      // .then(run) を積むと、同じ同期の直後に何本も起動してしまう。
      scope = sendAgain && active() ? connectedShelf() : null;
    } while (scope);
    runningScope = null;
    running = null;
  })();
  running = current;
  return current;
}

/** 位置を受け取る。少し前に同期したばかりなら、やり直さない。 */
export function refreshReading(maxAgeMs = 5000): Promise<void> {
  const scope = connectedShelf();
  if (!active() || !scope) return Promise.resolve();
  if (running) {
    if (runningScope !== scope) sendAgain = true;
    return running;
  }
  if (lastFinished?.scope === scope && Date.now() - lastFinished.time < maxAgeMs) return Promise.resolve();
  return run(scope);
}

/** 溜まった位置を今すぐ送る。走っている同期には間に合わないので、その後にもう一度走らせる。 */
export function sendReading(): Promise<void> {
  const scope = connectedShelf();
  if (!active() || !scope) return Promise.resolve();
  if (running) {
    sendAgain = true;
    return running;
  }
  return run(scope);
}

export function refreshReadingWithin(limitMs: number): Promise<void> {
  return Promise.race([refreshReading(), new Promise<void>((resolve) => { window.setTimeout(resolve, limitMs); })]);
}

/**
 * 読んだ位置を、棚の作品の位置として端末に置く。通信はしない（次の同期で送る）。
 * 圏外でも、端末に保存した作品でも置く。その棚に届いていれば、いまの同期の世代に結ぶ。
 */
export async function recordReading({ scope: { libraryId, subjectId }, work, view, page, position, line, finished }: ReadingWrite): Promise<void> {
  if (!active()) return;
  const scope = { libraryId, subjectId };
  const connected = connectedShelf();
  const shelf = sameReadingScope(scope, connected) ? connected : null;
  try { await invoke<void>("pc_reading_record", { scope, shelf, work, location: shelfLocation(view, page, position, line), finished }); } catch { /* 読書を止めない */ }
}

/** 今の版の本文。棚は、編集があればその編集、なければ版の写しに位置を結ぶ。 */
export function currentView(work: Pick<PcWork, "snapshotId" | "editId">): OpenedShelfWork["view"] {
  return work.editId === null ? { kind: "snapshot", id: work.snapshotId } : { kind: "edit", id: work.editId };
}

/** 最後に受け取った、棚のこの作品の位置。 */
export async function readShelfPosition(work: string): Promise<MobileReading | null> {
  const scope = connectedShelf();
  if (!active() || !scope) return null;
  try {
    const position = await invoke<MobileReading | null>("pc_reading_get", { scope, work });
    return connectedShelf() === scope ? position : null;
  } catch { return null; }
}

/** 棚と位置を受け渡す本か（読む画面で棚から開いた今の版の本）。 */
export function shelfReadingFor(document: OpenedShelfWork | null): OpenedShelfWork | null {
  return document && active() && connectedShelf() ? document : null;
}

/** 読む画面のページ（0 から）とその中の割合を、開いた本の版に結んだ棚の位置にする。 */
export function shelfLocation(view: OpenedShelfWork["view"], page: number, ratio: number, line?: SharedLine | null): MobileReadingLocation {
  return { viewKind: view.kind, viewId: view.id, page, ratioPpm: toPpm(ratio), ...(line ? { line: { mark: line.mark, partPpm: toPpm(line.part) } } : {}) };
}

const toPpm = (share: number) => Math.round(Math.min(1, Math.max(0, share)) * 1_000_000);

/**
 * 棚の位置を、手元の記録より新しいときだけ開始位置にする。この端末が書いた位置は、手元に
 * 細かい位置が残っているのでそちらを使う（入れ直して手元に何も無いときだけ棚の位置）。
 * 別の版や編集で読んでいた位置はページだけの目安にする。ほかで読み終えた・読書中から
 * 外した作品は頭から開く。
 */
export function shelfStart(remote: MobileReading | null, localTime: number, document: OpenedShelfWork): RemoteStart | null {
  if (!remote || remote.updatedAt === null) return null;
  if (remote.mine ? localTime > 0 : remote.updatedAt <= localTime) return null;
  if (remote.finished || !remote.location) {
    return { page: 0, ratio: 0, guide: false, deviceTime: remote.updatedAt, restart: remote.finished ? "finished" : "cleared" };
  }
  const sameText = remote.location.viewKind === document.view.kind && remote.location.viewId === document.view.id;
  const line = sameText ? remote.location.line : null;
  return {
    page: remote.location.page,
    ratio: sameText ? remote.location.ratioPpm / 1_000_000 : 0,
    ...(line ? { line: { mark: line.mark, part: line.partPpm / 1_000_000 } } : {}),
    guide: !sameText,
    deviceTime: remote.updatedAt,
  };
}
