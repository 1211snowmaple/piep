import type { ShelfEditorView, ShelfMedia, ShelfWork } from "@/services/shelfApi";
import type { RevisionMetadata } from "@/services/workInspectionApi";
import type { ReaderDocument } from "@/types/library";
import { getDemoEditor, getDemoReader } from "./demoData";
import { demoFileId, demoShelfCard, demoSnapshotId } from "./demoShelfCollections";

export function demoShelfWork(id: string): ShelfWork {
  return demoShelfWorkHead(getDemoReader(id));
}

export function demoShelfWorkHead({ download, versions }: Pick<ReaderDocument, "download" | "versions">): ShelfWork {
  return {
    ...demoShelfCard(download),
    caption: download.excerpt,
    authorKey: download.personId || download.authorId,
    authorIconFile: demoFileId(download.personIconPath),
    seriesKey: download.seriesId ?? null,
    editBaseVersion: null,
    lastCheckedAt: Date.parse("2026-12-29T18:20:00+09:00"),
    versions: versions.map((version) => ({
      snapshot: demoSnapshotId(download.id, version.version),
      version: version.version,
      saved_at: Date.parse(version.createdAt),
      text_length: version.textLength,
    })),
  };
}

export function demoShelfDocument(id: string, snapshot: unknown): ReaderDocument {
  const document = getDemoReader(id);
  if (snapshot === null) return document;
  const selected = document.versions.find(({ version }) => demoSnapshotId(id, version) === snapshot);
  if (!selected) {
    throw new Error("保存した版が見つかりません");
  }
  return getDemoReader(id, selected.version);
}

export function demoShelfMedia(document: ReaderDocument): ShelfMedia[] {
  return document.assets.map((asset) => ({
    kind: asset.mimeType?.startsWith("image/") ? "media" : "file",
    role: asset.assetType,
    name: asset.filename,
    mime_type: asset.mimeType,
    length: asset.fileSizeBytes ?? 0,
    file: demoFileId(asset.localPath),
  }));
}

export function demoShelfRevision(document: ReaderDocument): { text: string; metadata: RevisionMetadata } {
  const { download, plainText } = document;
  return {
    text: plainText,
    metadata: {
      title: download.title, caption: download.excerpt, author: download.authorName,
      series: download.seriesTitle ?? null, tags: download.tags,
      publishedAt: download.sourceCreatedAt, updatedAt: download.sourceUpdatedAt, assets: [],
    },
  };
}

export function demoShelfEditor(id: string): ShelfEditorView {
  const { download, blocks, baseVersion } = getDemoEditor(id);
  return {
    base: demoSnapshotId(id, baseVersion),
    baseVersion,
    generation: 0,
    active: null,
    draft: null,
    sourceTitle: download.title,
    blocks,
    media: [],
  };
}
