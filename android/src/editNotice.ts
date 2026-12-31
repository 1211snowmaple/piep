import { useSyncExternalStore } from "react";

/** 付け外しや追加の結果を一言だけ知らせる。どの画面から押しても同じ場所に出す。 */
export type EditNotice = { text: string; problem: boolean };

let notice: EditNotice | null = null;
let timer: number | null = null;
const listeners = new Set<() => void>();

function set(next: EditNotice | null) {
  notice = next;
  for (const listener of listeners) listener();
}

export function clearNotice(): void {
  if (timer !== null) window.clearTimeout(timer);
  timer = null;
  set(null);
}

export function showNotice(text: string, problem = true): void {
  if (timer !== null) window.clearTimeout(timer);
  timer = window.setTimeout(clearNotice, 3_500);
  set({ text, problem });
}

export const useEditNotice = (): EditNotice | null => useSyncExternalStore((listener) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}, () => notice);
