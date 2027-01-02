import { sourcePageUrl } from "@shared/sourcePageUrl";
import { invoke } from "@tauri-apps/api/core";
import { classifyWorkUrl, normalizeContentLinkUrl } from "@shared/contentLinkTarget";
import type { MobileSaveRequest } from "@shared/mobileApi";
import type { SaveTarget } from "@shared/saveState";
import { noticeBridge } from "./notices";
import type { ShelfScope } from "./shelf";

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

/** 依頼を取り下げる。待っている依頼は始めず、済んだ依頼は一覧から消す。 */
export const withdrawSaves = (library: ShelfScope, requestIds: string[]) => invoke<void>("pc_withdraw_saves", { library, requestIds });

/** 取得元の、その作品のページ。 */
export const workPageUrl = ({ source, sourceId }: SaveTarget) => sourcePageUrl(source, sourceId)!;
