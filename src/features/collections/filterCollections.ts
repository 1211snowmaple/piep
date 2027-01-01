import { matchesNames } from "@shared/searchText";
import type { WorkCollectionSummary } from "@/types/collections";

export function filterCollections(items: WorkCollectionSummary[], query: string): WorkCollectionSummary[] {
  if (!query.trim()) return items;
  return items.filter((collection) => matchesNames(query, collection.name, collection.description));
}
