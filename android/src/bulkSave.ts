import { formatNumber } from "@shared/format";
import { useSyncExternalStore } from "react";
import { showNotice } from "./editNotice";
import { pcErrorMessage, saveOfflineWork, type PcWork } from "./pcApi";

/**
 * 選んだ作品を、続けて端末に保存する。画面を移っても続く。
 * サーバーと端末に負担をかけないよう、一作品ずつ保存する。
 */
export type BulkSave = { total: number; done: number; failed: number; stopping: boolean };

/** 続けても同じ結果になる失敗。残りを試さずに止める。 */
const HOPELESS = new Set(["offline", "certificate_changed", "protocol_mismatch", "revoked", "library_changed", "not_paired"]);
/** 保存した一覧の読み直しは、作品ごとではなく、この間隔にまとめる。 */
const REFRESH_MS = 2_000;

let current: BulkSave | null = null;
let stop = false;
const listeners = new Set<() => void>();

function set(next: BulkSave | null) {
  current = next;
  for (const listener of listeners) listener();
}

export const useBulkSave = (): BulkSave | null => useSyncExternalStore((listener) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}, () => current);

const count = (value: number) => formatNumber(value);

/** いま保存している一作品は、最後まで保存する。 */
export function stopBulkSave(): void {
  if (!current) return;
  stop = true;
  set({ ...current, stopping: true });
}

/** 動いている間は次を始めない。 */
export async function startBulkSave(works: PcWork[], onSaved: () => void): Promise<void> {
  if (current || !works.length) return;
  stop = false;
  set({ total: works.length, done: 0, failed: 0, stopping: false });
  let problem: string | null = null;
  let refreshed = Date.now();
  let saved = 0;
  for (const work of works) {
    if (stop) break;
    try {
      await saveOfflineWork(work.id);
      saved += 1;
      set({ ...current!, done: current!.done + 1 });
    } catch (error) {
      problem ??= pcErrorMessage(error);
      set({ ...current!, done: current!.done + 1, failed: current!.failed + 1 });
      if (typeof error === "object" && error && "code" in error && HOPELESS.has(String(error.code))) break;
    }
    if (saved && Date.now() - refreshed >= REFRESH_MS) { refreshed = Date.now(); onSaved(); }
  }
  set(null);
  if (saved) onSaved();
  const rest = works.length - saved;
  if (!rest) showNotice(`${count(saved)}作品を端末に保存しました`, false);
  else if (problem) showNotice(saved ? `${count(saved)}作品を保存しました。残り${count(rest)}作品は保存できませんでした` : problem);
  else showNotice(`保存を中止しました（${count(saved)}作品は保存済み）`, false);
}
