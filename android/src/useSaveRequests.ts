import { useEffect, useRef } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { listSaveRequests, saveState } from "./saveRequests";
import { connectedShelf, connectedShelfKey } from "./shelf";
import { statusQueryKey } from "./workList";

const POLL_MS = 4_000;
export const saveRequestsKey = "save-requests";

/** サーバーに新しい作品が入ったので、一覧や件数を次に開いたときに取り直す。`own` は自分で読み直している一覧。 */
export function refreshAfterSave(queryClient: QueryClient, own: string) {
  const kept = new Set<unknown>([statusQueryKey[0], "offline-works", own]);
  void queryClient.invalidateQueries({ predicate: (query) => !kept.has(query.queryKey[0]) });
}

/** この端末の依頼の一覧。終わっていない依頼がある間だけ、画面を開いている間に読み直す。 */
export function useSaveRequests() {
  const queryClient = useQueryClient();
  const shelf = connectedShelf();
  const list = useQuery({
    queryKey: [saveRequestsKey, connectedShelfKey()],
    queryFn: () => listSaveRequests(shelf!),
    enabled: shelf !== null,
    staleTime: 0,
    retry: false,
    refetchInterval: ({ state: { data } }) => data && (data.waiting.length > 0 || data.items.some((item) => saveState(item).active)) ? POLL_MS : false,
  });
  const data = shelf ? list.data : undefined;

  const active = useRef(new Set<string>());
  useEffect(() => {
    if (!data) return;
    const finished = data.items.some((item) => item.status === "saved" && active.current.has(item.requestId));
    active.current = new Set(data.items.filter((item) => saveState(item).active).map((item) => item.requestId));
    if (finished) refreshAfterSave(queryClient, saveRequestsKey);
  }, [data, queryClient]);

  return { shelf, list, data };
}
