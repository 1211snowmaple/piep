import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listSaveRequests, saveState } from "./saveRequests";
import { connectedShelf, connectedShelfKey } from "./shelf";
import { statusQueryKey } from "./workList";

const POLL_MS = 4_000;
export const saveRequestsKey = "save-requests";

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

  // 保存が終わったら、一覧や件数を次に開いたときに取り直す。
  const active = useRef(new Set<string>());
  useEffect(() => {
    if (!data) return;
    const finished = data.items.some((item) => item.status === "saved" && active.current.has(item.requestId));
    active.current = new Set(data.items.filter((item) => saveState(item).active).map((item) => item.requestId));
    const kept = new Set<unknown>([statusQueryKey[0], "offline-works", saveRequestsKey]);
    if (finished) void queryClient.invalidateQueries({ predicate: (query) => !kept.has(query.queryKey[0]) });
  }, [data, queryClient]);

  return { shelf, list, data };
}
