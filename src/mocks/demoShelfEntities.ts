import type { ShelfEntityHead, ShelfEntityRow, shelfEntities, shelfPersonSeries } from "@/services/shelfApi";
import type { EntityFacet, ShelfEntry } from "@/types/library";
import { demoFacets, demoWorks } from "./demoData";
import { demoShelfCollections } from "./demoShelfCollections";
import { compareDemoSort, demoEntityId, demoWorkEntity, matchingDemoShelfWorks } from "./demoShelfSearch";

type Kind = "person" | "series";
type EntityOptions = Parameters<typeof shelfEntities>[1];
type SeriesOptions = Parameters<typeof shelfPersonSeries>[1];
const sum = (works: ShelfEntry[], value: (work: ShelfEntry) => number) => works.reduce((total, work) => total + value(work), 0);

function baseFacets(kind: Kind) {
  return kind === "person" ? demoFacets.authorEntities : demoFacets.series;
}

function profileLinks(kind: Kind, provider: string, key: string): string[] {
  if (kind !== "person" || provider !== "pixiv" || key !== "8001234") return [];
  return [
    "https://www.pixiv.net/users/8001234", "https://aoba-shiori.fanbox.cc/",
    "https://x.com/aoba_shiori", "https://skeb.jp/@aoba_shiori",
    "https://ci-en.dlsite.com/creator/8001",
  ];
}

export function demoEntityHead(kind: Kind, provider: string, key: string): ShelfEntityHead | null {
  const id = demoEntityId(kind, provider, key);
  const works = demoWorks.filter((work) => demoWorkEntity(work, kind) === id);
  const facet = baseFacets(kind).find((item) => item.source === provider && item.sourceKey === key);
  const first = works[0];
  const name = facet?.displayName ?? (kind === "person" ? first?.authorName : first?.seriesTitle);
  if (!name) return null;
  const saved = facet?.latestSavedAt ?? first?.savedAt;
  const at = saved ? Date.parse(saved) : null;
  const snapshot = at === null ? null : `${id}:2`;
  return {
    id, kind, provider, external_key: key, name, description: facet?.description ?? null,
    links: profileLinks(kind, provider, key), icon: null, banner: null, cover: null,
    is_concluded: kind === "series" ? false : null,
    published_content_count: kind === "series" ? (facet?.count ?? works.length) + 2 : null,
    work_count: facet?.count ?? works.length,
    total_text_length: sum(works, (work) => work.textLength), latest_saved_at: at,
    author: kind === "series" && first ? { name: first.authorName, provider, external_key: first.authorId ?? "", icon: null } : null,
    snapshot, version_number: snapshot ? 2 : null, last_checked_at: at, last_fetched_at: at,
    versions: at !== null && snapshot ? [{ snapshot, version: 2, saved_at: at, text_length: null }] : [],
  };
}

function entityRows(kind: Kind, facets: EntityFacet[], works: ShelfEntry[], countMatched: boolean): ShelfEntityRow[] {
  return facets.flatMap((facet) => {
    const id = demoEntityId(kind, facet.source, facet.sourceKey);
    const matches = works.filter((work) => demoWorkEntity(work, kind) === id);
    if (countMatched && !matches.length) return [];
    const latest = (value: (work: ShelfEntry) => string | null | undefined) =>
      Math.max(0, ...matches.map((work) => Date.parse(value(work) ?? "") || 0));
    return [{
      id, provider: facet.source, external_key: facet.sourceKey, name: facet.displayName,
      work_count: countMatched ? matches.length : facet.count, description: facet.description ?? null,
      is_concluded: kind === "series" ? false : null, icon: null, banner: null, cover: null,
      sample_title: matches[0]?.title ?? null,
      recent: kind === "person" ? matches.slice(0, 3).map((work) => ({
        provider: work.source, external_key: work.sourceId, title: work.title, author_name: work.authorName, cover: work.coverUrl,
      })) : [],
      author_name: kind === "series" ? matches[0]?.authorName ?? null : null, unsaved_count: kind === "series" ? 2 : 0, updated_at: null,
      latest_saved_at: latest((work) => work.savedAt) || Date.parse(facet.latestSavedAt ?? ""),
      latest_published_at: latest((work) => work.sourceCreatedAt),
      latest_updated_at: latest((work) => work.sourceUpdatedAt),
      total_text_length: sum(matches, (work) => work.textLength), total_size: sum(matches, (work) => work.fileSizeBytes),
      total_media: sum(matches, (work) => work.assetCount), total_revisions: sum(matches, (work) => work.currentVersion - 1),
      watch: matches.some((work) => work.watchUpdates) ? "watching" : null,
    }];
  });
}

const values = {
  work_count: (row: ShelfEntityRow) => row.work_count, saved: (row: ShelfEntityRow) => row.latest_saved_at,
  published: (row: ShelfEntityRow) => row.latest_published_at, updated: (row: ShelfEntityRow) => row.latest_updated_at,
  name: (row: ShelfEntityRow) => row.name, length: (row: ShelfEntityRow) => row.total_text_length,
  size: (row: ShelfEntityRow) => row.total_size, media: (row: ShelfEntityRow) => row.total_media,
  version: (row: ShelfEntityRow) => row.total_revisions,
};

function sortedRows(rows: ShelfEntityRow[], options: EntityOptions | SeriesOptions) {
  const search = options.query?.trim().toLocaleLowerCase("ja-JP") ?? "";
  const sort = options.sort ?? "work_count";
  const sign = (options.order ?? (sort === "name" ? "asc" : "desc")) === "asc" ? 1 : -1;
  return rows.filter((row) => `${row.name} ${row.description ?? ""}`.toLocaleLowerCase("ja-JP").includes(search))
    .sort((a, b) => sign * (compareDemoSort(values[sort](a), values[sort](b)) || a.id.localeCompare(b.id)));
}

export function demoEntities(kind: Kind, options: EntityOptions): Awaited<ReturnType<typeof shelfEntities>> {
  const { any_tag: _anyTag, ...workFilters } = options.filter;
  const filtersWork = Boolean(options.series) || Object.values(workFilters).some((value) => value != null);
  const works = matchingDemoShelfWorks(options.filter, null, options.series);
  const rows = sortedRows(entityRows(kind, baseFacets(kind), works, filtersWork), options).filter((row) => {
    const scope = options.scope;
    return (scope?.concluded == null || row.is_concluded === scope.concluded)
      && (scope?.min_work_count == null || row.work_count >= scope.min_work_count)
      && (scope?.watch == null || row.watch === ({ watched: "watching", paused: "paused", unwatched: null })[scope.watch]);
  });
  const offset = options.offset ?? 0;
  return { items: rows.slice(offset, offset + options.limit), total: rows.length };
}

export function demoPersonSeries(person: string, options: SeriesOptions): Awaited<ReturnType<typeof shelfPersonSeries>> {
  const rows = sortedRows(entityRows("series", demoFacets.series, matchingDemoShelfWorks({ person }), true), options);
  const offset = options.offset ?? 0;
  const items = rows.slice(offset, offset + options.limit);
  return { items, next: offset + items.length < rows.length ? offset + items.length : null, total: rows.length };
}

export function demoEntityTags(kind: Kind, id: string, limit: number) {
  const counts = new Map<string, number>();
  for (const work of matchingDemoShelfWorks({ [kind]: id })) {
    for (const tag of work.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([name, count]) => ({ name, count }));
}

export function demoEntityCollections(kind: Kind, id: string) {
  const works = new Set(matchingDemoShelfWorks({ [kind]: id }).map((work) => `${work.source}:${work.sourceId}`));
  return structuredClone(demoShelfCollections.filter((item) =>
    item.members.some((member) => works.has(`${member.provider}:${member.external_key}`)))
    .map(({ members: _members, ...summary }) => summary));
}
