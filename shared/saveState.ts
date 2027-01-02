// 携帯から頼まれた保存の様子の言い方。携帯の「処理状況」とサーバーの管理画面で同じものを使う。
import { providerLabel } from "./brand/providers";
import type { MobileSaveRequest } from "./mobileApi";

export type SaveTarget = { source: string; sourceId: string };

/** 断られた理由。次にすることは、行のボタンが示す。 */
const attentionText: Record<string, (source: string) => string> = {
  auth_required: (source) => `${source}の接続が切れています`,
  restricted: () => "閲覧が制限されています",
  missing: () => "削除されたか、非公開になっています",
  source_busy: (source) => `${source}との通信に失敗しました`,
};

export type SaveTone = "busy" | "saved" | "failed";

/**
 * 依頼の今の様子。`label` は印に、`text` は一行の文に使う。`retry` はやり直して結果が変わりうるとき、
 * `reconnect` は先に取得元へつなぎ直す必要があるとき。
 */
export function saveState(request: Pick<MobileSaveRequest, "source" | "status" | "reason">): { label: string; text: string; detail: string | null; tone: SaveTone; retry: boolean; reconnect: boolean; open: boolean; active: boolean } {
  const { source, status, reason } = request;
  const still = { detail: null, retry: false, reconnect: false, open: false, active: false };
  if (status === "saved") {
    return reason === "incomplete"
      ? { ...still, label: "一部未保存", text: "一部を保存できませんでした", tone: "failed", retry: true, open: true }
      : { ...still, label: "保存済み", text: "保存しました", tone: "saved", open: true };
  }
  if (status === "attention") {
    const known = attentionText[reason ?? ""];
    return { ...still, label: "失敗", text: known?.(providerLabel(source)) ?? "保存できませんでした", tone: "failed", retry: reason !== "missing", reconnect: reason === "auth_required" };
  }
  return status === "saving"
    ? { ...still, label: "保存中", text: "保存中", tone: "busy", active: true }
    : { ...still, label: "待機中", text: "待機中", detail: "前の処理が終わると始まります", tone: "busy", active: true };
}

/** 題が分からない作品の呼び方。 */
export const targetName = ({ source, sourceId }: SaveTarget) => `${providerLabel(source)}の${source === "pixiv" ? "小説" : "投稿"} ${sourceId}`;
