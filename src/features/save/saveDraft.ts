import type { PageRows, SidebarDownloadType, SidebarItem } from "@/features/browser/downloadCandidates";

export type SaveSource = "pixiv" | "fanbox";

export interface SaveJobRun {
  jobId: string;
  itemIds: ReadonlySet<string>;
}

interface SaveDraft extends PageRows<SidebarItem> {
  downloadType: SidebarDownloadType | null;
  analysisTargetId: string | null;
  lastAnalysisKey: string | null;
  browserUrl: string | null;
  unconfirmedJob: SaveJobRun | null;
}

const emptyDraft = (): SaveDraft => ({
  items: [],
  pageOrder: new Map(),
  downloadType: null,
  analysisTargetId: null,
  lastAnalysisKey: null,
  browserUrl: null,
  unconfirmedJob: null,
});

// 候補一覧はアプリを閉じるまで保つ。一覧に投稿の本文が含まれることもあり、
// localStorage に置くと大きなデータや個人の情報が重複して残る。
const drafts: Record<SaveSource, SaveDraft> = {
  pixiv: emptyDraft(),
  fanbox: emptyDraft(),
};
const analysisRevision: Record<SaveSource, number> = { pixiv: 0, fanbox: 0 };
const listeners = new Set<() => void>();

export function readSaveDraft(source: SaveSource): SaveDraft {
  return drafts[source];
}

export function subscribeSaveDraft(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function updateSaveDraft(
  source: SaveSource,
  updater: (current: SaveDraft) => SaveDraft,
): void {
  const next = updater(drafts[source]);
  if (next === drafts[source]) return;
  drafts[source] = next;
  listeners.forEach((listener) => listener());
}

export function beginSaveDraftAnalysis(source: SaveSource): number {
  return ++analysisRevision[source];
}

export function isLatestSaveDraftAnalysis(source: SaveSource, revision: number): boolean {
  return analysisRevision[source] === revision;
}

/** 別の画面から「開いたら一覧を読む」と頼まれた取得元。読むのは一度だけ。 */
const listReadRequests = new Set<SaveSource>();

export function requestListRead(source: SaveSource): void {
  listReadRequests.add(source);
}

export function consumeListRead(source: SaveSource): boolean {
  return listReadRequests.delete(source);
}

export function resetSaveDraftsForTest(): void {
  listReadRequests.clear();
  drafts.pixiv = emptyDraft();
  drafts.fanbox = emptyDraft();
  analysisRevision.pixiv = 0;
  analysisRevision.fanbox = 0;
  listeners.forEach((listener) => listener());
}
