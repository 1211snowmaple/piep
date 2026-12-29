import { invoke } from "@tauri-apps/api/core";
import { getIpc } from "./ipc";
import type {
  CollectionAdditionResult,
  CollectionKind,
  CollectionNameCandidate,
  CollectionSuggestion,
  CollectionSweepResult,
  SuggestionDraft,
  WorkKey,
} from "@/types/collections";

/** 作品（UUID）を種に候補を作る。 */
export function generateCollectionSuggestion(seedWorks: string[], limit = 60): Promise<CollectionSuggestion> {
  return invoke<CollectionSuggestion>("generate_collection_suggestion", {
    request: { seedWorks, limit },
  });
}

/**
 * すでにあるコレクションに、名前の案を出し直す。
 *
 * 束は作ったあとで中身が変わる。作品を足せば共有タグが変わり、外せば題名の
 * 共通部分も変わる。作ったときの名前に縛られる理由は無い。保存はしない。
 */
export function proposeCollectionNames(collectionId: string): Promise<CollectionNameCandidate[]> {
  return invoke<CollectionNameCandidate[]>("propose_collection_names", { collectionId });
}

/**
 * 棚全体を走査して、束の候補を作り直す。
 *
 * 意味索引を全部読むので、画面を開いた瞬間に走らせるものではない。
 * 利用者が「探す」と言ったときだけ動かす。
 */
export function sweepCollectionCandidates(): Promise<CollectionSweepResult> {
  return getIpc().invoke<CollectionSweepResult>("sweep_collection_candidates");
}

/**
 * すでにあるコレクションへ、あとから入れるとよさそうな作品を探す。
 *
 * 束は作った時点で閉じない。新作は毎日届くし、旧作をあとから保存することも
 * ある。押しても保存はしない — 返るのは案だけで、入れるかどうかは利用者が
 * 決める。
 */
export function suggestCollectionAdditions(collectionId: string): Promise<CollectionAdditionResult> {
  return invoke<CollectionAdditionResult>("suggest_collection_additions", { collectionId });
}

/**
 * 走査で出た候補を、まとめて片付ける。
 *
 * 消えるのは下書きだけで、「二度と出さない」とは記録しない — 規則が変われば、
 * また出てくる。系統を選んで閉じる引数は持たない。系統を選んで閉じたい人は
 * いなかったので、その道ごとやめた。
 */
export function dismissSweptSuggestions(): Promise<number> {
  return invoke<number>("dismiss_swept_suggestions");
}

export function listCollectionSuggestions(stateFilter: "pending" | "accepted" | "rejected" | "all" = "pending"): Promise<CollectionSuggestion[]> {
  return getIpc().invoke<CollectionSuggestion[]>("list_collection_suggestions", { stateFilter });
}

export function acceptCollectionSuggestion(input: {
  suggestionId: string;
  name?: string | null;
  collectionKind?: CollectionKind | null;
  memberKeys?: WorkKey[] | null;
  /** 新しく作らずに足すコレクション。今の並びは変えず、新しい作品だけを隣り合う位置へ入れる。 */
  collection?: string | null;
}): Promise<AcceptedCollection> {
  return invoke<AcceptedCollection>("accept_collection_suggestion", { input });
}

/** 候補を採って作ったコレクション。棚では ID が UUID。 */
export interface AcceptedCollection {
  id: string;
  name: string;
}

/** 既定の案をそのまま採るときは名前を送らない。名前を常に送ると backend は
 * 利用者が編集したと解釈し、自動案まで `manual` に変えてしまう。 */
export function suggestionNameOverride(proposedName: string, selectedName: string): string | undefined {
  return selectedName === proposedName ? undefined : selectedName;
}

/** `memberKeys` は、否定の反応を利用者がチェックを残した作品に限る。外した作品は、
 * 後でまた候補になれる。 */
export function rejectCollectionSuggestion(suggestionId: string, memberKeys?: WorkKey[]): Promise<boolean> {
  return invoke<boolean>("reject_collection_suggestion", { suggestionId, memberKeys: memberKeys ?? null });
}

/** 確認の途中の状態（保留と直しかけの内容）を残す。どちらも無ければ、残していた分を消す。 */
export function saveCollectionSuggestionReview(suggestionId: string, held: boolean, draft: SuggestionDraft | null): Promise<boolean> {
  return invoke<boolean>("save_collection_suggestion_review", { suggestionId, held, draft });
}

/** 候補から外した判断を取り消し、もう一度確認できるようにする。 */
export function restoreCollectionSuggestion(suggestionId: string): Promise<boolean> {
  return invoke<boolean>("restore_collection_suggestion", { suggestionId });
}
