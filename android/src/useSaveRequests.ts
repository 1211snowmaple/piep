import { useEffect, useRef } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import type { MobileUpdateCheck, MobileUpdateRun } from "@shared/mobileApi";
import { useSeenNotices } from "./notices";
import { saveState } from "@shared/saveState";
import { listSaveRequests } from "./saveRequests";
import { connectedShelf, connectedShelfKey } from "./shelf";
import { statusQueryKey } from "./workList";

const POLL_MS = 4_000;
export const saveRequestsKey = "save-requests";

/** サーバーに新しい作品が入ったので、一覧や件数を次に開いたときに取り直す。`own` は自分で読み直している一覧。 */
export function refreshAfterSave(queryClient: QueryClient, own: string) {
  const kept = new Set<unknown>([statusQueryKey[0], "offline-works", own]);
  void queryClient.invalidateQueries({ predicate: (query) => !kept.has(query.queryKey[0]) });
}

/**
 * この端末の依頼の一覧。終わっていない依頼がある間だけ、画面を開いている間に読み直す。
 * 下メニューの数のように、開いたままの所から見るときは `follow` を外し、自分では読み直さない。
 */
export function useSaveRequests(follow = true) {
  const queryClient = useQueryClient();
  const shelf = connectedShelf();
  const list = useQuery({
    queryKey: [saveRequestsKey, connectedShelfKey()],
    queryFn: () => listSaveRequests(shelf!),
    enabled: shelf !== null,
    staleTime: 0,
    retry: false,
    refetchInterval: ({ state: { data } }) => follow && data && (data.waiting.length > 0 || data.items.some((item) => saveState(item).active)) ? POLL_MS : false,
  });
  const data = shelf ? list.data : undefined;

  const active = useRef(new Set<string>());
  useEffect(() => {
    if (!data || !follow) return;
    const finished = data.items.some((item) => item.status === "saved" && active.current.has(item.requestId));
    active.current = new Set(data.items.filter((item) => saveState(item).active).map((item) => item.requestId));
    if (finished) refreshAfterSave(queryClient, saveRequestsKey);
  }, [data, follow, queryClient]);

  return { shelf, list, data };
}

const checkKey = "update-check";

/** サーバーの自動保存の様子。確認している間だけ読み直す。 */
export function useUpdateCheck() {
  const queryClient = useQueryClient();
  const shelf = connectedShelf();
  const queryKey = [checkKey, connectedShelfKey()];
  const query = useQuery({
    queryKey,
    queryFn: () => invoke<MobileUpdateCheck>("pc_update_check", { library: shelf }),
    enabled: shelf !== null,
    staleTime: 0,
    retry: false,
    refetchInterval: ({ state: { data } }) => data?.checking ? POLL_MS : false,
  });
  const data = shelf ? query.data : undefined;

  const wasChecking = useRef(false);
  useEffect(() => {
    if (!data) return;
    if (wasChecking.current && !data.checking) refreshAfterSave(queryClient, checkKey);
    wasChecking.current = data.checking;
  }, [data, queryClient]);

  const shownAt = data && !data.checking ? data.last?.startedAt ?? null : null;
  useSeenNotices("checks", shownAt);
  useSeenNotices("works", shownAt);

  /** サーバーに頼み、返ってきた様子をそのまま出す。 */
  const ask = async (command: "pc_start_update_check" | "pc_cancel_update_check" | "pc_set_update_schedule", args: object = {}) => {
    try { queryClient.setQueryData(queryKey, await invoke<MobileUpdateCheck>(command, { library: shelf, ...args })); }
    catch (error) { void query.refetch(); throw error; }
  };

  return { shelf, query, data, ask };
}

/** これまでの確認の結果。確認が終わるたびに読み直す。 */
export function useUpdateHistory(check: MobileUpdateCheck | undefined): MobileUpdateRun[] {
  const shelf = connectedShelf();
  return useQuery({
    queryKey: ["update-history", connectedShelfKey(), check?.checking, check?.last?.startedAt],
    queryFn: () => invoke<MobileUpdateRun[] | null>("pc_update_history", { library: shelf }),
    enabled: shelf !== null && check !== undefined,
    staleTime: 0,
    retry: false,
  }).data ?? [];
}
