import { foldText } from "@shared/searchText";
import type { WorkCollectionSummary } from "@/types/collections";

export function filterCollections(items: WorkCollectionSummary[], query: string): WorkCollectionSummary[] {
  const normalized = foldText(query);
  if (!normalized) return items;
  return items.filter((collection) =>
    foldText(`${collection.name} ${collection.description ?? ""}`).includes(normalized));
}
