import { useCallback, useEffect, useState } from "react";

/** アプリを閉じている間の知らせ。受け取りと表示は Android の側（`Notices.kt`）にある。 */
interface NoticeBridge {
  status: () => string;
  turnOn: () => void;
  turnOff: () => void;
  soon: () => void;
  seen: (topic: string, at: number) => void;
  openSettings: () => void;
  turnOnUpdates: () => void;
  turnOffUpdates: () => void;
  seenUpdate: (version: string) => void;
  takeOpened: () => string | null;
}

export interface NoticeStatus {
  enabled: boolean;
  /** OS がこのアプリの通知を許しているか。 */
  allowed: boolean;
  /** 最後にサーバーへ確かめられた時刻。まだなら 0。 */
  checkedAt: number;
  /** 最後の確認ができなかった理由。 */
  issue: string | null;
  /** アプリの新しい版を知らせるか。サーバーの知らせとは別に選ぶ。 */
  updates: boolean;
}

/** 押された知らせの行き先。知らない画面は本棚にする。 */
export type NoticeTarget =
  | { page: "work"; source: string; sourceId: string }
  | { page: "library" | "saves" | "updates" | "appUpdate" };

declare global {
  interface Window {
    piepAndroidNotices?: NoticeBridge;
    piepAndroidNoticeOpened?: () => void;
  }
}

export const noticeBridge = (): NoticeBridge | null => window.piepAndroidNotices ?? null;

function readStatus(): NoticeStatus | null {
  try { return JSON.parse(noticeBridge()?.status() ?? "null") as NoticeStatus | null; } catch { return null; }
}

/** 知らせの様子。OS の設定から戻ったときと、裏で確かめ終えたときに読み直す。 */
export function useNoticeStatus(): [NoticeStatus | null, () => void] {
  const [status, setStatus] = useState(readStatus);
  const refresh = useCallback(() => setStatus(readStatus()), []);
  useEffect(() => {
    window.addEventListener("piep-notices", refresh);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("piep-notices", refresh);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);
  return [status, refresh];
}

/** 画面で結果を見たので、同じことを後から知らせない。`at` はサーバーが返した時刻。 */
export function useSeenNotices(topic: "saves" | "works" | "checks", at: number | null) {
  useEffect(() => {
    if (!at) return;
    const mark = () => { if (document.visibilityState === "visible") noticeBridge()?.seen(topic, at); };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [topic, at]);
}

/** 押された知らせの行き先を一度だけ受け取る。ほかのアプリも同じ形で開けるので、決まった画面だけに絞る。 */
export function takeOpenedNotice(): NoticeTarget | null {
  const raw = noticeBridge()?.takeOpened();
  if (!raw) return null;
  try {
    const { page, source, sourceId } = JSON.parse(raw) as Record<string, unknown>;
    if (page === "saves" || page === "updates" || page === "appUpdate") return { page };
    if (page === "work" && (source === "pixiv" || source === "fanbox") && typeof sourceId === "string" && /^\d{1,20}$/.test(sourceId)) {
      return { page, source, sourceId };
    }
  } catch { /* 読めない行き先でも、押したら本棚は開く。 */ }
  return { page: "library" };
}
