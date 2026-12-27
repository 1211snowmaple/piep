import { invoke } from "@tauri-apps/api/core";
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

/**
 * 共有や貼り付けの文字列から、保存を頼める作品を探す。題名やタグが付いていても URL だけを読む。
 * 別の作品の URL が二つ以上あれば、どれを頼むのか決められないので `several` を返す。
 */
export function saveTargetFrom(text: string): SaveTarget | "several" | null {
  let found: SaveTarget | null = null;
  for (const [raw] of text.matchAll(/(?:https|pixiv):\/\/[!-~]+/gi)) {
    let url: URL;
    try { url = new URL(normalizeContentLinkUrl(raw.replace(/[)\]>"',.]+$/, ""))); } catch { continue; }
    const work = classifyWorkUrl(url);
    if (!work) continue;
    if (found && (found.source !== work.source || found.sourceId !== work.id)) return "several";
    found = { source: work.source, sourceId: work.id };
  }
  return found;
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

const attentionText: Record<string, string> = {
  auth_required: "取得元への接続が無いか、切れています。デスクトップ版で接続し直してから、頼み直してください。",
  restricted: "取得元の制限で、今の接続では読めません。",
  missing: "取得元に見つかりません。削除されたか、非公開になっています。",
  source_busy: "取得元が混み合っているか、通信に失敗しました。時間をおいて頼み直してください。",
};

/** 依頼の今の様子。`retry` は頼み直して結果が変わりうるとき。 */
export function saveState(request: Pick<MobileSaveRequest, "status" | "reason">): { label: string; detail: string | null; retry: boolean; open: boolean; active: boolean } {
  const { status, reason } = request;
  if (status === "saved") {
    const incomplete = reason === "incomplete";
    return { label: "保存済み", detail: incomplete ? "一部の画像などを保存できませんでした。" : null, retry: incomplete, open: true, active: false };
  }
  if (status === "attention") {
    return { label: "要対応", detail: attentionText[reason ?? ""] ?? "保存できませんでした。", retry: reason !== "missing", open: false, active: false };
  }
  return { label: status === "saving" ? "保存中" : "受付済み", detail: null, retry: false, open: false, active: true };
}
