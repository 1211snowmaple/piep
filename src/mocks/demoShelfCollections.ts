import { demoCollections, demoSuggestions } from "./demoData";
import type { ShelfCard, ShelfCollection } from "@/services/shelfApi";
import type { ShelfEntry } from "@/types/library";

const covers = new Map<string, string>();
const coverIds = new Map<string, string>();

export function demoFileId(url: string | null | undefined): string | null {
  if (!url) return null;
  const previous = coverIds.get(url);
  if (previous) return previous;
  // 本番と同じ形の識別子でテストし、見本の画像だけを URL に戻せるようにする。
  const id = (covers.size + 1).toString(16).padStart(64, "0");
  covers.set(id, url);
  coverIds.set(url, id);
  return id;
}

export function demoLibraryFileUrl(fingerprint: string): string | null {
  return covers.get(fingerprint) ?? null;
}

export function demoShelfCard(work: ShelfEntry): ShelfCard {
  const cover = demoFileId(work.coverUrl);
  return {
    id: work.id,
    snapshot_id: demoSnapshotId(work.id, work.currentVersion),
    edit_id: null,
    provider: work.source,
    external_key: work.sourceId,
    content_type: work.contentType,
    title: work.title,
    author_name: work.authorName,
    author_key: work.authorId,
    saved_at: Date.parse(work.savedAt),
    published_at: work.sourceCreatedAt ? Date.parse(work.sourceCreatedAt) : null,
    updated_at: work.sourceUpdatedAt ? Date.parse(work.sourceUpdatedAt) : null,
    text_length: work.textLength,
    logical_size: work.fileSizeBytes,
    media_count: work.assetCount,
    version_number: work.currentVersion,
    favorite: work.favorite,
    reading: work.reading ?? null,
    watching: work.watchUpdates,
    revised: false,
    image_count: work.assetCount,
    file_count: 0,
    excerpt: work.excerpt,
    tags: work.tags,
    cover,
    coverFile: cover,
    series_title: work.seriesTitle ?? null,
    series_position: null,
  };
}

export function demoSnapshotId(work: string, version: number): string {
  return `demo-snapshot-${work}-${version}`;
}

export const demoShelfCollections: ShelfCollection[] = demoCollections.map((collection) => ({
  id: collection.id,
  name: collection.name,
  description: collection.description,
  ordered: collection.collectionKind === "ordered",
  cover: demoFileId(collection.coverPath),
  cover_image: demoFileId(collection.coverImagePath),
  cover_mode: collection.coverMode,
  name_source: collection.nameSource,
  track: "manual",
  tiles: collection.coverTiles.map((tile) => ({
    provider: tile.source, external_key: tile.sourceId, title: tile.title,
    author_name: tile.authorName, cover: demoFileId(tile.coverPath),
  })),
  revision: collection.revision,
  member_count: collection.memberCount,
  available_count: collection.availableCount,
  total_text_length: collection.totalTextLength,
  created_at: Date.parse(collection.createdAt),
  updated_at: Date.parse(collection.updatedAt),
  members: collection.members.map((member) => ({
    provider: member.source, external_key: member.sourceId,
    work: member.work ? demoShelfCard(member.work) : null,
    title: member.title, author_name: member.authorName, cover: demoFileId(member.coverPath),
    text_length: member.textLength, position: member.position, role: member.memberRole,
    added_by: member.addedBy, pinned: member.pinned, note: member.note, missing: member.missing,
    created_at: Date.parse(member.createdAt), updated_at: Date.parse(member.updatedAt),
    editions: (member.editions ?? []).map(demoShelfCard),
  })),
}));

export const demoShelfSuggestions = demoSuggestions.map((suggestion) => ({
  ...suggestion,
  members: suggestion.members.map((member) => ({ ...member, coverPath: demoFileId(member.coverPath) })),
}));
