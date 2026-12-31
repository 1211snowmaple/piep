import type { WorkCollectionSummary } from "@/types/collections";

export function filterCollections(items: WorkCollectionSummary[], query: string): WorkCollectionSummary[] {
  const normalized = query.trim().toLocaleLowerCase("ja-JP");
  if (!normalized) return items;
  return items.filter((collection) =>
    `${collection.name} ${collection.description ?? ""}`.toLocaleLowerCase("ja-JP").includes(normalized));
}
