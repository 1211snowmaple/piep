import { demoAdvancedSettings, demoIndexStatus, demoServerStatus, updateDemoAdvancedSettings } from "@/mocks/demoSettings";
import { demoContinueReading, demoGroupReading, demoNeighbors, demoNextReads } from "@/mocks/demoNextReads";
import { demoShelfSearch } from "@/mocks/demoShelfSearch";
import { demoEntities, demoEntityCollections, demoEntityHead, demoEntityTags, demoPersonSeries } from "@/mocks/demoShelfEntities";
import type { SearchSuggestion } from "@/types/library";
import { previewUpdateCommands } from "./previewUpdateIpc";
import { listenInPreview } from "./previewEvents";
import { demoBrowserUrl, demoBrowserUsers, demoBrowserWorks, demoFanboxCandidates, demoPixivCandidates, setDemoBrowserUrl } from "@/mocks/demoSavePreview";
import { describeDownloadTarget } from "@/features/browser/downloadCandidates";
import { demoEpubPreview, demoExportEpub, demoFileContent, demoFileKinds, demoFiles, demoTemplates } from "@/mocks/demoEpub";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { demoDashboard, demoFacets, demoWorks } from "@/mocks/demoData";
import { demoLibraryFileUrl, demoShelfCollections, demoShelfSuggestions } from "@/mocks/demoShelfCollections";
import { demoShelfDocument, demoShelfEditor, demoShelfMedia, demoShelfRevision, demoShelfWork } from "@/mocks/demoShelfWorks";
import type { CollectionSweepResult } from "@/types/collections";
import type { ReaderOutlineEntry, ReaderSearchHit } from "@/types/library";
import type { getEntityProfileRepairStatus } from "./dbApi";
import type { shelfContent, shelfEntities, shelfPersonSeries, ShelfEntityKey, ShelfListQuery, ShelfTextSearch } from "./shelfApi";
import type { shelfDiagnostics, shelfOriginalImageStatus } from "./shelfHealthApi";

const maintenanceUnavailableReason = "プレビューではライブラリの照合・保守や、公開元からの取り直しはできません。";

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
  pendingLibraryTasks: 0,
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

const collectionSweep = {
  bundles: demoShelfSuggestions, savedSearchSuggestions: [], semanticUsed: true, note: null,
} satisfies CollectionSweepResult;

const collectionSummaries = demoShelfCollections.map(({ members: _members, ...summary }) => summary);


export const previewIpc = {
  isPreview: true,
  async openExternalUrl(url: string) {
    window.open(url, "_blank", "noopener,noreferrer");
  },
  async invoke<T>(command: string, args?: InvokeArgs): Promise<T> {
    // 見本の型は各ラッパーの応答に合わせ、型の橋渡しはコマンドの振り分けに閉じる。
    const work = args && "work" in args && typeof args.work === "string" ? args.work : null;
    const snapshot = args && "snapshot" in args ? args.snapshot : null;
    const update = previewUpdateCommands.get(command);
    if (update) return update((args ?? {}) as Record<string, unknown>) as T;
    switch (command) {
      case "shelf_status": return { state: "ready", path: "C:\\Users\\preview\\AppData\\Roaming\\io.github.u1211snowmaple.piep\\library" } as T;
      case "list_saved_searches": return [] as T;
      case "shelf_dashboard":
        return structuredClone(demoDashboard) as T;
      case "shelf_search_index_status":
      case "get_search_index_status":
        return structuredClone(demoIndexStatus) as T;
      case "shelf_counts":
        return { total: 1284, favorite: 84, watched: 7, reading: 12, finished: 18, revised: 3 } as T;
      case "shelf_restore_state":
        return { pending: null, last: null } as T;
      case "server_status":
        return structuredClone(demoServerStatus) as T;
      case "settings_advanced_get":
        return demoAdvancedSettings() as T;
      case "settings_advanced_save":
        if (args && "values" in args) return updateDemoAdvancedSettings(args.values as Record<string, number>) as T;
        break;
      case "shelf_filter_facets":
        return structuredClone(demoFacets) as T;
      case "shelf_search_filter_facets":
        if (args && "kind" in args && "limit" in args && typeof args.limit === "number") {
          const query = "query" in args && typeof args.query === "string" ? args.query.toLocaleLowerCase("ja-JP") : "";
          return structuredClone((args.kind === "authors" ? demoFacets.authors : demoFacets.tags)
            .filter((row) => row.name.toLocaleLowerCase("ja-JP").includes(query)).slice(0, args.limit)) as T;
        }
        break;
      case "shelf_search_suggest":
        if (args && "text" in args && typeof args.text === "string" && "limit" in args && typeof args.limit === "number") {
          const query = args.text.toLocaleLowerCase("ja-JP");
          const items: SearchSuggestion[] = [
            ...demoFacets.tags.map((tag): SearchSuggestion => ({ kind: "tag", label: tag.name, value: tag.name, count: tag.count })),
            ...demoFacets.authorEntities.map((author): SearchSuggestion => ({
              kind: "author", label: author.displayName, value: author.displayName, count: author.count,
              exactMatch: author.displayName.toLocaleLowerCase("ja-JP") === query, source: author.source, sourceKey: author.sourceKey,
            })),
            ...demoFacets.series.map((series): SearchSuggestion => ({
              kind: "series", label: series.displayName, value: `${series.source}:${series.sourceKey}`, count: series.count,
              exactMatch: series.displayName.toLocaleLowerCase("ja-JP") === query, source: series.source, sourceKey: series.sourceKey,
            })),
          ];
          return { items: items.filter((item) => item.label.toLocaleLowerCase("ja-JP").includes(query)).slice(0, args.limit) } as T;
        }
        break;
      case "shelf_find_work":
        if (args && "provider" in args && "key" in args) {
          const { provider, key } = args;
          const item = demoWorks.find((work) => work.source === provider && work.sourceId === key);
          return (item ? { id: item.id, title: item.title } : null) as T;
        }
        break;
      case "shelf_entity":
        if (args && "kind" in args && (args.kind === "person" || args.kind === "series")
            && "provider" in args && typeof args.provider === "string" && "key" in args && typeof args.key === "string") {
          return demoEntityHead(args.kind, args.provider, args.key) as T;
        }
        break;
      case "shelf_entities":
        if (args && "kind" in args && (args.kind === "person" || args.kind === "series")) {
          return demoEntities(args.kind, args as unknown as Parameters<typeof shelfEntities>[1]) as T;
        }
        break;
      case "shelf_person_series":
        if (args && "person" in args && typeof args.person === "string") {
          return demoPersonSeries(args.person, args as unknown as Parameters<typeof shelfPersonSeries>[1]) as T;
        }
        break;
      case "shelf_entity_tags":
      case "shelf_entity_collections":
        if (args && "entity" in args && typeof args.entity === "string" && "kind" in args && (args.kind === "person" || args.kind === "series")) {
          return (command === "shelf_entity_tags"
            ? demoEntityTags(args.kind, args.entity, "limit" in args && typeof args.limit === "number" ? args.limit : 200)
            : demoEntityCollections(args.kind, args.entity)) as T;
        }
        break;
      case "shelf_entity_original":
        if (args && "entity" in args && typeof args.entity === "string") {
          const [kind, provider, key] = args.entity.split(":");
          const profile = kind === "demo-person" || kind === "demo-series" ? demoEntityHead(kind === "demo-person" ? "person" : "series", provider, key) : null;
          return (profile ? JSON.stringify(profile, null, 2) : null) as T;
        }
        break;
      case "shelf_diagnostics": return structuredClone(diagnostics) as T;
      case "shelf_assist_load_note": return null as T;
      case "shelf_assist_work_tags": return [] as T;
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
      case "connection_status":
        return { pixiv: { name: "見本の接続", webSession: true }, fanbox: { name: "見本の接続" } } as T;
      case "destroy_embedded_browser":
        setDemoBrowserUrl("");
        return undefined as T;
      case "open_embedded_browser":
      case "navigate_embedded_browser":
        if (args && "url" in args && typeof args.url === "string") {
          setDemoBrowserUrl(args.url);
          return undefined as T;
        }
        break;
      case "get_embedded_browser_url":
        return demoBrowserUrl() as T;
      case "get_standalone_browser_url":
        return null as T;
      case "read_browser_page_work_candidates":
      case "read_browser_page_user_candidates":
        if (args && "source" in args && (args.source === "pixiv" || args.source === "fanbox")) {
          return (command === "read_browser_page_work_candidates" ? demoBrowserWorks(args.source) : demoBrowserUsers(args.source)) as T;
        }
        break;
      case "fetch_pixiv_novel_by_url":
        if (args && "url" in args && typeof args.url === "string") {
          const [work] = demoPixivCandidates("work", describeDownloadTarget(args.url).id);
          if (!work) throw new Error("見本の作品が見つかりません");
          return work as T;
        }
        break;
      case "fetch_pixiv_series_novels":
        if (args && "seriesId" in args && typeof args.seriesId === "string") return { items: demoPixivCandidates("series", args.seriesId), truncated: false } as T;
        break;
      case "fetch_pixiv_user_novels":
        if (args && "userId" in args && typeof args.userId === "string") return { items: demoPixivCandidates("author", args.userId), truncated: false } as T;
        break;
      case "fetch_fanbox_post":
        if (args && "postId" in args && typeof args.postId === "string") {
          const [post] = demoFanboxCandidates("work", args.postId);
          if (!post) throw new Error("見本の作品が見つかりません");
          return { data: post, accountKey: "demo" } as T;
        }
        break;
      case "fetch_fanbox_creator_posts":
        if (args && "creatorId" in args && typeof args.creatorId === "string") {
          return { data: { items: demoFanboxCandidates("author", args.creatorId), truncated: false }, accountKey: "demo" } as T;
        }
        break;
      case "shelf_work":
        if (work !== null) return structuredClone(demoShelfWork(work)) as T;
        break;
      case "shelf_work_collections":
        return structuredClone(demoShelfCollections
          .filter((item) => item.members.some((member) => member.work?.id === work))
          .map(({ members: _members, ...summary }) => summary)) as T;
      case "list_pending_revisions":
        return [] as T;
      case "shelf_content":
        if (work !== null && args && "page" in args && args.page === 0) {
          const demo = demoShelfDocument(work, snapshot);
          const content = {
            page: 0, pageCount: 1, html: demo.html, totalPlainTextChars: demo.plainText.length, sourcePageStarts: [0],
          } satisfies Awaited<ReturnType<typeof shelfContent>>;
          return content as T;
        }
        break;
      case "shelf_outline":
        if (work !== null) {
          const { html } = demoShelfDocument(work, snapshot);
          return Array.from(html.matchAll(/<h[1-6]>([^<]+)<\/h[1-6]>/g), ([, title], index): ReaderOutlineEntry => ({ page: 0, index, title })) as T;
        }
        break;
      case "shelf_search_content":
        if (work !== null && args && "query" in args && typeof args.query === "string") {
          const { plainText } = demoShelfDocument(work, snapshot);
          const query = args.query.trim().toLocaleLowerCase();
          if (!query) return [] as T;
          const text = plainText.toLocaleLowerCase();
          const first = text.indexOf(query);
          const hits: ReaderSearchHit[] = first < 0 ? [] : [{
            page: 0, snippet: plainText.slice(Math.max(0, first - 20), first + query.length + 30), count: text.split(query).length - 1,
          }];
          return hits as T;
        }
        break;
      case "shelf_continue_reading":
        return demoContinueReading() as T;
      case "shelf_group_reading":
        return demoGroupReading(args as { kind: "series" | "collection"; group: string }) as T;
      case "shelf_neighbors":
        if (work !== null) return demoNeighbors(work) as T;
        break;
      case "shelf_next_reads":
        if (work !== null) return demoNextReads(work) as T;
        break;
      case "shelf_media":
        if (work !== null) return demoShelfMedia(demoShelfDocument(work, snapshot)) as T;
        break;
      case "shelf_revision_snapshot":
        if (work !== null) return demoShelfRevision(demoShelfDocument(work, snapshot)) as T;
        break;
      case "shelf_original":
        if (work !== null) {
          const { download } = demoShelfDocument(work, snapshot);
          return JSON.stringify({ title: download.title, author: download.authorName, tags: download.tags }, null, 2) as T;
        }
        break;
      case "shelf_editor":
      case "shelf_editor_source":
        if (work !== null) return demoShelfEditor(work) as T;
        break;
      case "shelf_edit_history":
        return { generation: 0, active: null, draft: null, archived: [] } as T;
      case "shelf_save_editor":
      case "shelf_edit_pointer":
        // 編集画面で入力と反映の操作を試せる。見本の内容は開き直すと元に戻る。
        if (work !== null) {
          demoShelfWork(work);
          return { generation: 0, active: null, draft: null } as T;
        }
        break;
      case "shelf_search":
        if (args && "search" in args && "query" in args) {
          return demoShelfSearch(args.search as ShelfTextSearch, args.query as ShelfListQuery, "person" in args ? args.person as ShelfEntityKey | null : null) as T;
        }
        break;
      case "list_epub_templates":
        return structuredClone(demoTemplates) as T;
      case "get_template_files":
        return structuredClone(demoFiles) as T;
      case "list_template_file_kinds":
        return structuredClone(demoFileKinds) as T;
      case "read_template_file":
        if (args && "filename" in args && typeof args.filename === "string") return demoFileContent(args.filename) as T;
        break;
      case "preview_epub_template":
        if (args && "workId" in args && (args.workId === null || typeof args.workId === "string")) return demoEpubPreview(args.workId) as T;
        break;
      case "export_epub_batch":
        if (args && "workIds" in args && Array.isArray(args.workIds) && args.workIds.every((id) => typeof id === "string")
            && "outputDir" in args && typeof args.outputDir === "string") {
          await new Promise((resolve) => setTimeout(resolve, 500));
          return demoExportEpub(args.workIds, args.outputDir) as T;
        }
        break;
    }
    throw new Error(`プレビューではこの操作を実行できません（${command}）。`);
  },
  listen: listenInPreview,
  libraryFileUrl: demoLibraryFileUrl,
  maintenanceUnavailableReason,
};
