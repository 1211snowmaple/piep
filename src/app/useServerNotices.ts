import { useEffect, useRef } from "react";
import { notifications } from "@mantine/notifications";
import { isTauriRuntime } from "@/services/dbApi";
import { subscribeTauriEvent } from "@/services/eventBus";
import { shelfFindWork } from "@/services/shelfApi";

export interface ServerNoticeTarget {
  page: string;
  source: string | null;
  sourceId: string | null;
}

interface ServerNotice {
  title: string;
  text: string;
  target: ServerNoticeTarget;
}

/** 知らせを押したときに開く画面。サーバーで保存した作品は、まだ手元に届いていないことがある。 */
export async function serverNoticePath({ page, source, sourceId }: ServerNoticeTarget): Promise<string> {
  if (page === "work" && source && sourceId) {
    const work = await shelfFindWork(source, sourceId).catch(() => null);
    if (work) return `/works/${work.id}`;
  }
  // 確認の結果も取得元の接続も、サーバーの設定で見て直す。
  return page === "server" || page === "updates" ? "/settings?section=server" : "/library";
}

/** サーバーの知らせ。窓を見ている間は画面の中に出し、ほかの窓を見ている間は OS の通知が出る。 */
export function useServerNotices(navigate: (path: string) => void) {
  const go = useRef(navigate);
  go.current = navigate;
  useEffect(() => {
    if (!isTauriRuntime()) return undefined;
    const open = (target: ServerNoticeTarget) => void serverNoticePath(target).then((path) => go.current(path));
    const stops = [
      subscribeTauriEvent<ServerNotice[]>("server-notices", ({ payload }) => {
        for (const { title, text, target } of payload) {
          const id = notifications.show({
            title,
            message: text,
            color: "piep",
            // 同じ知らせは二度届かないので、席を外していても残す。
            autoClose: false,
            style: { whiteSpace: "pre-line" },
            onClick: () => { notifications.hide(id); open(target); },
          });
        }
      }),
      subscribeTauriEvent<ServerNoticeTarget>("server-notice-opened", ({ payload }) => open(payload)),
    ];
    return () => stops.forEach((stop) => stop());
  }, []);
}
