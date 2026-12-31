import { formatNumber } from "@shared/format";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { pcErrorMessage, type PcWork } from "./pcApi";
import { connectedShelf, setShelfFavorite, type ShelfScope } from "./shelf";
import { useAppNavigation } from "./appHistory";
import { clearNotice, showNotice } from "./editNotice";
import { readRevision, nextReadRevision } from "./readFreshness";

/**
 * 端末で付け外ししたお気に入り。サーバーの返事を待たずに画面へ出し、失敗したら戻す。
 *
 * 一覧・詳細・読書画面はそれぞれ別の時点の作品を持っているので、ここを通して同じ値を見る。
 * 画面の控えは取得元と取得元の作品番号の組で引き、更新の要求には登録した棚の作品 UUID を使う。
 * 棚の作品は更新世代（`generation`）も覚え、次の付け外しの `expected` に使う。
 */
type Entry = { favorite: boolean; busy: boolean; revision: number; generation?: string };

const CONFLICT_NOTICE = "ほかの端末かデスクトップで先に変わっていたので、今の値に合わせました";

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 接続先ごとの値なので、登録を変えたら前の本棚の変更を忘れる。 */
export function forgetFavoriteChanges(): void {
  entries.clear();
  clearNotice();
  emit();
}

/** 付け外しで中身が変わる一覧。 */
const QUERIES = ["shelf-count", "metadata", "works", "works-page", "collection"];
const refresh = (queryClient: QueryClient) => { for (const name of QUERIES) void queryClient.invalidateQueries({ queryKey: [name] }); };

const keyOf = (work: Pick<PcWork, "source" | "sourceId">) => `${work.source}:${work.sourceId}`;

/**
 * 作品のお気に入りの今の値と、押せるときの切り替え口。
 * サーバーが書き込みに対応しているときだけ `onToggle` を返す。
 */
export function useFavorite(work: PcWork): { favorite: boolean; busy: boolean; onToggle?: (next: boolean) => void } {
  useSyncExternalStore(subscribe, () => version);
  const navigation = useAppNavigation();
  const queryClient = useQueryClient();
  const key = keyOf(work);
  const entry = entries.get(key);
  const remoteRevision = readRevision(work);
  const refreshed = entry && !entry.busy && remoteRevision > entry.revision;
  const favorite = refreshed ? work.favorite : entry?.favorite ?? work.favorite;
  const busy = entry?.busy ?? false;

  const remoteGeneration = work.favoriteGeneration;
  useEffect(() => {
    if (!refreshed || entries.get(key) !== entry) return;
    entries.set(key, { favorite: work.favorite, busy: false, revision: remoteRevision, generation: remoteGeneration });
    emit();
  }, [entry, key, refreshed, remoteRevision, remoteGeneration, work.favorite]);

  const refreshQueries = useCallback(() => refresh(queryClient), [queryClient]);

  const shelf = navigation.canWriteFavorites ? connectedShelf() : null;
  const generation = (refreshed ? undefined : entry?.generation) ?? remoteGeneration ?? "0";

  const toggle = useCallback((next: boolean) => {
    const before = entries.get(key);
    const previous = { favorite, generation: before?.generation };
    if (before?.busy || !shelf) return;
    const pending: Entry = { favorite: next, busy: true, revision: nextReadRevision(), generation: previous.generation };
    entries.set(key, pending);
    emit();
    setShelfFavorite(shelf, work.id, generation, next)
      .then((stored) => {
        // 接続変更後に届いた古いサーバーの返事は、新しい本棚へ当てない。
        if (entries.get(key) !== pending) return;
        entries.set(key, { favorite: stored.favorite, busy: false, revision: nextReadRevision(), generation: stored.generation });
        emit();
        if (stored.conflict) showNotice(CONFLICT_NOTICE);
        // サイドバーの件数と、お気に入りで絞った一覧を次に開いたときに合わせる。
        refreshQueries();
      })
      .catch((error: unknown) => {
        if (entries.get(key) !== pending) return;
        entries.set(key, { favorite: previous.favorite, busy: false, revision: nextReadRevision(), generation: previous.generation });
        emit();
        showNotice(pcErrorMessage(error));
        refreshQueries();
      });
  }, [favorite, generation, key, refreshQueries, shelf, work.id]);

  return { favorite, busy, onToggle: shelf ? toggle : undefined };
}

/** 選んだ作品をまとめて付け外しする。もうその状態の作品には送らない。終わったら知らせる文を返す。 */
export async function favoriteWorks(shelf: ShelfScope, works: PcWork[], next: boolean, queryClient: QueryClient): Promise<string | null> {
  let changed = 0;
  let problem: string | null = null;
  for (const work of works) {
    const key = keyOf(work);
    const entry = entries.get(key);
    const newer = entry && readRevision(work) <= entry.revision;
    if (entry?.busy || (newer ? entry.favorite : work.favorite) === next) continue;
    try {
      const stored = await setShelfFavorite(shelf, work.id, (newer ? entry.generation : undefined) ?? work.favoriteGeneration ?? "0", next);
      entries.set(key, { favorite: stored.favorite, busy: false, revision: nextReadRevision(), generation: stored.generation });
      if (stored.favorite === next) changed += 1;
    } catch (error) { problem = pcErrorMessage(error); break; }
  }
  emit();
  refresh(queryClient);
  if (problem) { showNotice(problem); return null; }
  return changed ? `${formatNumber(changed)}作品を${next ? "お気に入りに追加しました" : "お気に入りから外しました"}` : `すべて${next ? "お気に入りに入っています" : "お気に入りに入っていません"}`;
}
