import type { PcConnectionStatus, ReadingScope } from "./pcApi";

const storageKey = "piep.android.last-reading-scope";

/**
 * 「続きを読む」に出す棚と利用者。圏外では、同じ接続先で最後に読んでいた棚を使う。
 * 端末にある記録を出すだけなので、つながっていなくても読みかけは消えない。
 * 接続を解除したとき、許可が無くなったとき、棚が無いときは出さない。
 */
export function readingScopeFor(status: PcConnectionStatus | null, connected: ReadingScope | null): ReadingScope | null {
  if (!status?.url) return null;
  if (connected) {
    const scope = { libraryId: connected.libraryId, subjectId: connected.subjectId };
    try { localStorage.setItem(storageKey, JSON.stringify({ url: status.url, ...scope })); } catch { /* 覚えられなくても、つながっている間は使える。 */ }
    return scope;
  }
  if (status.reachable || (status.issue !== "offline" && status.issue !== "local_network")) return null;
  try {
    const last = JSON.parse(localStorage.getItem(storageKey) ?? "null") as ({ url: string } & ReadingScope) | null;
    return last?.url === status.url && last.libraryId && last.subjectId ? { libraryId: last.libraryId, subjectId: last.subjectId } : null;
  } catch { return null; }
}
