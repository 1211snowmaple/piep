import { useSyncExternalStore } from "react";

/**
 * いま端末に保存している作品。保存は画面を移っても続くので、カードの中ではなくここで覚える。
 */
let saving: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function set(next: Set<string>): void {
  saving = next;
  listeners.forEach((listener) => listener());
}

export async function trackSaving<T>(workId: string, save: Promise<T>): Promise<T> {
  set(new Set(saving).add(workId));
  try { return await save; }
  finally {
    const next = new Set(saving);
    next.delete(workId);
    set(next);
  }
}

export const useSavingWorks = (): ReadonlySet<string> => useSyncExternalStore((listener) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}, () => saving);
