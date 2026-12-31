import { invoke } from "@tauri-apps/api/core";
import { providerLabel } from "@shared/brand/providers";
import { classifyWorkUrl, normalizeContentLinkUrl } from "@shared/contentLinkTarget";
import type { MobileSaveRequest } from "@shared/mobileApi";
import { noticeBridge } from "./notices";
import type { ShelfScope } from "./shelf";

export type SaveTarget = { source: string; sourceId: string };
type TitledTarget = SaveTarget & { title?: string | null };
type RefusedSave = TitledTarget & { message: string };

/** サーバーの答えをまだ受け取っていない依頼。一覧を読むたびに、同じ依頼として送り直す。 */
export type WaitingSave = TitledTarget & { requestId: string };

export interface SaveRequestList {
  allowed: boolean;
  items: MobileSaveRequest[];
  waiting: WaitingSave[];
  /** 送り直したが断られた依頼。 */
  refused: RefusedSave[];
}

/** まとめて頼んだ結果。返事の無かった分は端末に控えてあり、一覧を読むたびに送り直す。 */
export interface SaveDelivery {
  accepted: number;
  refused: RefusedSave[];
  waiting: number;
  message: string | null;
}

/** 共有や貼り付けの文字列から、保存できる作品を探す。題名やタグが付いていても URL だけを読む。 */
export function saveTargetsFrom(text: string): SaveTarget[] {
  const found = new Map<string, SaveTarget>();
  for (const [raw] of text.matchAll(/(?:https|pixiv):\/\/[!-~]+/gi)) {
    let url: URL;
    try { url = new URL(normalizeContentLinkUrl(raw.replace(/[)\]>"',.]+$/, ""))); } catch { continue; }
    const work = classifyWorkUrl(url);
    if (work) found.set(`${work.source}:${work.id}`, { source: work.source, sourceId: work.id });
  }
  return [...found.values()];
}

export async function requestSaves(library: ShelfScope, targets: TitledTarget[]) {
  const delivery = await invoke<SaveDelivery>("pc_request_saves", { library, works: targets.map(({ source, sourceId, title }) => ({ source, sourceId, title: title || null })) });
  if (delivery.accepted) noticeBridge()?.soon();
  return delivery;
}

/** 渡した ID のうち、サーバーの本棚にもう保存してあるもの。 */
export const savedWorkIds = (library: ShelfScope, source: string, ids: string[]) =>
  invoke<string[]>("pc_saved_works", { library, source, ids });

export const listSaveRequests = (library: ShelfScope) => invoke<SaveRequestList>("pc_save_requests", { library });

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

/** 依頼を取り下げる。待っている依頼は始めず、済んだ依頼は一覧から消す。 */
export const withdrawSaves = (library: ShelfScope, requestIds: string[]) => invoke<void>("pc_withdraw_saves", { library, requestIds });

/** 取得元の、その作品のページ。 */
export const workPageUrl = ({ source, sourceId }: SaveTarget) => source === "pixiv" ? `https://www.pixiv.net/novel/show.php?id=${sourceId}` : `https://www.fanbox.cc/posts/${sourceId}`;
