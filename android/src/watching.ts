import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAppNavigation } from "./appHistory";
import { showNotice } from "./editNotice";
import { pcErrorMessage } from "./pcApi";
import { nextReadRevision, readRevision } from "./readFreshness";
import { listSaveRequests } from "./saveRequests";
import { connectedShelf, connectedShelfKey, setTargetWatching, setWorkWatching, type ShelfScope } from "./shelf";

/**
 * 端末で付け外しした更新の監視。お気に入りと同じく、返事を待たずに画面へ出し、失敗したら戻す。
 * 作品・作者・シリーズは一覧と画面で別々に読むので、ここを通して同じ値を見る。
 */
type Entry = { watching: boolean; busy: boolean; revision: number };
export type WatchTarget =
  | { kind: "work"; id: string; source: string; key: string }
  | { kind: "author" | "series"; source: string; key: string };

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let version = 0;

function put(key: string, entry: Entry) {
  entries.set(key, entry);
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 接続先ごとの値なので、登録を変えたら忘れる。 */
export function forgetWatchChanges(): void {
  entries.clear();
  version += 1;
  for (const listener of listeners) listener();
}

/**
 * この端末から、保存と監視を頼めるか。監視を付けるとサーバーが取得元を見に行く数が増えるので、
 * 作品の保存と同じ許可で決まる。分からない間は頼めない扱いにする。
 */
export function useSavePermission(): boolean {
  const navigation = useAppNavigation();
  const shelf = navigation.canWriteFavorites ? connectedShelf() : null;
  return useQuery({
    queryKey: ["save-allowed", connectedShelfKey()],
    queryFn: () => listSaveRequests(shelf!).then((requests) => requests.allowed),
    enabled: shelf !== null,
    staleTime: 60_000,
    retry: false,
  }).data === true && shelf !== null;
}

const send = (shelf: ShelfScope, target: WatchTarget, next: boolean) => target.kind === "work"
  ? setWorkWatching(shelf, target.id, next)
  : setTargetWatching(shelf, target.kind, target.source, target.key, next);

/** 監視の今の値。頼める端末でだけ `onToggle` を返す。 */
export function useWatching(target: WatchTarget, remote: { watching: boolean; readSequence?: number }): { watching: boolean; busy: boolean; onToggle?: (next: boolean) => void } {
  useSyncExternalStore(subscribe, () => version);
  const allowed = useSavePermission();
  const queryClient = useQueryClient();
  const key = `${target.kind}:${target.source}:${target.key}`;
  const entry = entries.get(key);
  const remoteRevision = readRevision(remote);
  const refreshed = entry && !entry.busy && remoteRevision > entry.revision;
  const watching = refreshed || !entry ? remote.watching : entry.watching;
  const { kind, source } = target;
  const id = target.kind === "work" ? target.id : target.key;

  useEffect(() => {
    if (refreshed && entries.get(key) === entry) put(key, { watching: remote.watching, busy: false, revision: remoteRevision });
  }, [entry, key, refreshed, remote.watching, remoteRevision]);

  const toggle = useCallback((next: boolean) => {
    const shelf = connectedShelf();
    if (!shelf || entries.get(key)?.busy) return;
    const pending: Entry = { watching: next, busy: true, revision: nextReadRevision() };
    put(key, pending);
    const wanted: WatchTarget = kind === "work" ? { kind, id, source, key: "" } : { kind, source, key: id };
    send(shelf, wanted, next).then((stored) => {
      // 接続を変えたあとに届いた返事は当てない。
      if (entries.get(key) !== pending) return;
      put(key, { watching: stored.watching, busy: false, revision: nextReadRevision() });
      showNotice(stored.watching ? "更新監視をオンにしました" : "更新監視をオフにしました", false);
      for (const name of kind === "work" ? ["metadata", "works", "works-page", "collection"] : ["entity-detail", "entities", "entity-series"]) void queryClient.invalidateQueries({ queryKey: [name] });
    }).catch((error: unknown) => {
      if (entries.get(key) !== pending) return;
      put(key, { watching: !next, busy: false, revision: nextReadRevision() });
      showNotice(pcErrorMessage(error));
      void queryClient.invalidateQueries({ queryKey: ["save-allowed"] });
    });
  }, [id, key, kind, queryClient, source]);

  return { watching, busy: entry?.busy ?? false, onToggle: allowed ? toggle : undefined };
}
