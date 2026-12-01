import type { InvokeArgs } from "@tauri-apps/api/core";
import { getDemoReader } from "@/mocks/demoData";
import { demoLibraryFileUrl, demoShelfCollections, demoShelfSuggestions } from "@/mocks/demoShelfCollections";
import type { CollectionSweepResult } from "@/types/collections";
import type { getEntityProfileRepairStatus } from "./dbApi";
import type { shelfContent, shelfSearch, ShelfListQuery, ShelfTextSearch } from "./shelfApi";
import type { shelfDiagnostics, shelfOriginalImageStatus } from "./shelfHealthApi";

const maintenanceUnavailableReason = "プレビューでは棚の照合・保守や、公開元からの取り直しはできません。";

const diagnostics = {
  measuredAt: "2026-11-25T03:00:00Z",
  works: 1284,
  versions: 1392,
  textLength: 31_400_000,
  media: 8241,
  files: 9633,
  logicalBytes: 14_680_000_000,
  storedBytes: 14_000_000_000,
  databaseBytes: 94_000_000,
  walBytes: 1_200_000,
  liveDatabaseBytes: 93_400_000,
  fragmentationPercent: 0.64,
  lexicalIndexBytes: 36_000_000,
  lexicalIndexSegments: 8,
  historyIndexBytes: 3_800_000,
  semanticIndexBytes: 210_000_000,
  processMemoryBytes: 286_000_000,
  processPrivateMemoryBytes: 244_000_000,
  gpuDedicatedMemoryBytes: 67_000_000,
  gpuSharedMemoryBytes: 9_000_000,
  searchIndex: {
    totalWorks: 1284, indexedWorks: 1284, pendingWorks: 0, isComplete: true, phase: "ready",
    semanticIndexedChunks: 2408, semanticIndexedWorks: 1284, semanticPendingWorks: 0,
    semanticEnabled: true, semanticModelReady: true, embeddingProvider: "cpu", gpuEnabled: false,
  },
} satisfies Awaited<ReturnType<typeof shelfDiagnostics>>;

const profileStatus = {
  personCount: 2, seriesCount: 1, totalCount: 3, running: false, progress: null,
} satisfies Awaited<ReturnType<typeof getEntityProfileRepairStatus>>;

const originalImages = {
  covers: 12, illustrations: 4, running: false, progress: null,
} satisfies Awaited<ReturnType<typeof shelfOriginalImageStatus>>;

// 診断は検索の総件数だけを使う。作品一覧の見本は一覧を移すときに追加する。
const incompleteWorks = {
  page: { items: [], next: null, total: 2 }, intent: null, matches: [], cards: [],
} satisfies Awaited<ReturnType<typeof shelfSearch>>;

function isIncompleteCountRequest(args: InvokeArgs | undefined): boolean {
  if (!args || !("query" in args) || !("search" in args)) return false;
  const query = args.query as ShelfListQuery | undefined;
  const search = args.search as ShelfTextSearch | undefined;
  return search?.text === "" && query?.filter?.acquisition === "incomplete"
    && query.limit === 1 && query.count && "person" in args && args.person === null;
}

const collectionSweep = {
  bundles: demoShelfSuggestions, savedSearchSuggestions: [], semanticUsed: true, note: null,
} satisfies CollectionSweepResult;

const collectionSummaries = demoShelfCollections.map(({ members: _members, ...summary }) => summary);

export const previewIpc = {
  async invoke<T>(command: string, args?: InvokeArgs): Promise<T> {
    // 見本の型は各ラッパーの応答に合わせ、型の橋渡しはコマンドの振り分けに閉じる。
    switch (command) {
      case "shelf_diagnostics": return structuredClone(diagnostics) as T;
      case "get_entity_profile_repair_status": return structuredClone(profileStatus) as T;
      case "shelf_original_image_status": return structuredClone(originalImages) as T;
      case "shelf_collections": return structuredClone(collectionSummaries) as T;
      case "shelf_collection": {
        const id = args && "id" in args ? args.id : undefined;
        const collection = demoShelfCollections.find((item) => item.id === id);
        if (!collection) throw new Error("コレクションが見つかりません");
        return structuredClone(collection) as T;
      }
      case "list_collection_suggestions":
        if (args && "stateFilter" in args) {
          const state = args.stateFilter;
          if (state === "all" || state === "pending") return structuredClone(demoShelfSuggestions) as T;
          if (state === "accepted" || state === "rejected") return [] as T;
        }
        break;
      case "sweep_collection_candidates": return structuredClone(collectionSweep) as T;
      case "shelf_content":
        if (args && "work" in args && typeof args.work === "string" && args.snapshot === null && args.page === 0) {
          const demo = getDemoReader(args.work);
          const content = {
            page: 0, pageCount: 1, html: demo.html, totalPlainTextChars: demo.plainText.length, sourcePageStarts: [0],
          } satisfies Awaited<ReturnType<typeof shelfContent>>;
          return content as T;
        }
        break;
      case "shelf_search":
        if (isIncompleteCountRequest(args)) return structuredClone(incompleteWorks) as T;
        break;
    }
    throw new Error(`プレビューではこの操作を実行できません（${command}）。`);
  },
  async listen() {
    // プレビューの診断は読み取り専用なので、進捗イベントは発生しない。
    return () => undefined;
  },
  libraryFileUrl: demoLibraryFileUrl,
  maintenanceUnavailableReason,
};
