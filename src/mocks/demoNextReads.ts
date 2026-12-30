import type { ShelfContinueReading, ShelfGroupReading, ShelfNeighbor, ShelfNeighbors, ShelfNextReads } from "@/services/shelfApi";
import type { ShelfEntry } from "@/types/library";
import { demoWorks, getDemoWork } from "./demoData";
import { demoShelfCard, demoShelfCollections } from "./demoShelfCollections";

const neighbor = (work: ShelfEntry): ShelfNeighbor => ({ ...demoShelfCard(work), resumable: work.id === "103" });

/** 見本の作品の、シリーズの前後の話。公開日の順に並べる。 */
export function demoNeighbors(id: string): ShelfNeighbors[] {
  const work = getDemoWork(id);
  if (!work.seriesId) return [];
  const order = demoWorks
    .filter((other) => other.source === work.source && other.seriesId === work.seriesId)
    .sort((left, right) => (left.sourceCreatedAt ?? "").localeCompare(right.sourceCreatedAt ?? ""));
  const index = order.findIndex((other) => other.id === id);
  if (order.length < 2) return [];
  return [{
    kind: "series", id: `demo-series:${work.source}:${work.seriesId}`, title: work.seriesTitle ?? "", position: index + 1, total: order.length,
    previous: index > 0 ? neighbor(order[index - 1]) : null,
    next: index + 1 < order.length ? neighbor(order[index + 1]) : null,
  }];
}

/** 見本のホームの「読みかけ」。 */
export function demoContinueReading(): ShelfContinueReading[] {
  const row = (id: string, daysAgo: number, progress: ShelfContinueReading["progress"]): ShelfContinueReading =>
    ({ ...demoShelfCard(getDemoWork(id)), progress, readAt: Date.now() - daysAgo * 86_400_000, nextEpisode: progress === null });
  return [
    row("101", 0, { page: 4, pages: 9, ratio: 0.42 }),
    row("107", 1, null),
    row("103", 3, { page: 1, pages: 1, ratio: 0.38 }),
  ];
}

/** 見本のシリーズ・コレクションの「続きを読む」。一作目を読み終え、次が読みかけ。 */
export function demoGroupReading({ kind, group }: { kind: "series" | "collection"; group: string }): ShelfGroupReading {
  const [, source, seriesId] = group.split(":");
  const works = kind === "collection"
    ? (demoShelfCollections.find((item) => item.id === group)?.tiles ?? []).map((tile) => demoWorks.find((work) => work.sourceId === tile.external_key)).filter((work) => work !== undefined)
    : demoWorks.filter((work) => work.source === source && work.seriesId === seriesId)
      .sort((left, right) => (left.sourceCreatedAt ?? "").localeCompare(right.sourceCreatedAt ?? ""));
  const at = works.length > 1 ? 1 : 0;
  return {
    total: works.length, finished: at,
    next: works[at] ? { ...demoShelfCard(works[at]), progress: { page: 2, pages: 5, ratio: 0.38 }, position: at + 1, readAt: Date.now() - 86_400_000 } : null,
  };
}

/** 見本の作品の、次に読む作品の候補。 */
export function demoNextReads(id: string): ShelfNextReads[] {
  const work = getDemoWork(id);
  const offered = demoWorks.filter((other) => other.id !== id && !(work.seriesId && other.seriesId === work.seriesId));
  const byAuthor = offered.filter((other) => other.authorId === work.authorId);
  const similar = offered.filter((other) => other.authorId !== work.authorId);
  const candidate = (other: ShelfEntry) => ({ ...neighbor(other), sharedTags: other.tags.filter((tag) => work.tags.includes(tag)).slice(0, 3) });
  const groups: ShelfNextReads[] = [
    { kind: "author", collection: null, title: work.authorName, works: byAuthor.map(candidate) },
    { kind: "similar", collection: null, title: "", works: similar.map(candidate) },
  ];
  return groups.filter((group) => group.works.length > 0);
}
