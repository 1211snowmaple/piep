import type { ShelfCard, ShelfEntityKey, ShelfFilter, ShelfListQuery, ShelfTextSearch, shelfSearch } from "@/services/shelfApi";
import type { ShelfEntry } from "@/types/library";
import { demoWorks } from "./demoData";
import { demoShelfCard } from "./demoShelfCollections";

const revisionsPending = new Set(["101", "107", "110"]);
const reading = new Set(["101", "103"]);
const incomplete = new Set(["108", "112"]);

export function demoEntityId(kind: "person" | "series", provider: string, key: string) {
  return `demo-${kind}:${provider}:${key}`;
}

export function demoWorkEntity(work: ShelfEntry, kind: "person" | "series"): string | null {
  const key = kind === "person" ? work.personId ?? work.authorId : work.seriesId;
  return key ? demoEntityId(kind, work.source, key) : null;
}

function inRange(value: number, range: ShelfFilter["text_length"]): boolean {
  return !range || ((range.min == null || value >= range.min) && (range.max == null || value <= range.max));
}

function matchesFlag(expected: boolean | null | undefined, value: boolean) {
  return expected == null || value === expected;
}

function matchesFilter(work: ShelfEntry, filter: ShelfFilter) {
  const has = (tag: string) => work.tags.includes(tag);
  const date = filter.date;
  const value = date ? (date.field === "published" ? work.sourceCreatedAt : date.field === "updated" ? work.sourceUpdatedAt : work.savedAt) : null;
  const media = work.assetCount ?? 0;
  const hasFiles = work.contentType === "image";
  const hasImages = media > 0;
  const savedRevision = work.currentVersion > 1;
  const pending = revisionsPending.has(work.id);
  const hasIncomplete = incomplete.has(work.id);
  return (!filter.provider || work.source === filter.provider)
    && (!filter.content_type || work.contentType === filter.content_type)
    && matchesFlag(filter.favorite, work.favorite)
    && matchesFlag(filter.watching, work.watchUpdates)
    && matchesFlag(filter.reading, reading.has(work.id))
    && matchesFlag(filter.edited, false)
    && matchesFlag(filter.has_cover, Boolean(work.coverUrl))
    && matchesFlag(filter.in_series, Boolean(work.seriesId))
    && (!filter.media || ({
      any: media > 0, none: media === 0, images: hasImages, files: hasFiles, images_and_files: hasImages && hasFiles,
    })[filter.media])
    && (!filter.revision || ({
      revised: pending || savedRevision, pending_revision: pending, saved_revisions: savedRevision, first_version: !savedRevision,
    })[filter.revision])
    && (!filter.acquisition || ({
      complete: !hasIncomplete, attention: hasIncomplete, incomplete: hasIncomplete, unavailable: false,
      restricted: false, error: false, dismissed: false,
    })[filter.acquisition])
    && inRange(work.textLength, filter.text_length)
    && inRange(media, filter.media_count)
    && inRange(work.fileSizeBytes, filter.logical_size)
    && (!date || (value != null && (date.from === null || Date.parse(value) >= date.from) && (date.until === null || Date.parse(value) < date.until)))
    && (!filter.tags?.length || (filter.any_tag ? filter.tags.some(has) : filter.tags.every(has)))
    && !filter.excluded_tags?.some(has)
    && (!filter.authors?.length || filter.authors.includes(work.authorName))
    && !filter.excluded_authors?.includes(work.authorName)
    && (!filter.works || filter.works.includes(work.id))
    && (!filter.person || demoWorkEntity(work, "person") === filter.person)
    && (!filter.series || demoWorkEntity(work, "series") === filter.series);
}

const fold = (value: string) => value.toLocaleLowerCase("ja-JP");

export function demoMatchesKey(provider: string, key: string | null | undefined, match: ShelfEntityKey | null | undefined) {
  return !match || ((!match.provider || match.provider === provider) && match.key === key);
}

export function matchingDemoShelfWorks(filter: ShelfFilter, person?: ShelfEntityKey | null, series?: ShelfEntityKey | null) {
  return demoWorks.filter((work) => matchesFilter(work, filter)
    && demoMatchesKey(work.source, work.personId ?? work.authorId, person)
    && demoMatchesKey(work.source, work.seriesId, series));
}

function matchesText(work: ShelfEntry, text: string): boolean {
  const fields = [work.title, work.authorName, work.seriesTitle ?? "", work.excerpt ?? "", ...work.tags].join(" ");
  const terms = text.match(/(?:[^\s"]|"[^"]*")+/g) ?? [];
  return terms.every((term) => {
    const [prefix, ...parts] = term.split(":");
    const value = parts.join(":").replace(/^"|"$/g, "");
    switch (prefix) {
      case "tag": return work.tags.some((tag) => fold(tag) === fold(value));
      case "author": return fold(work.authorName).includes(fold(value));
      case "series": return parts.length > 1 ? work.source === parts[0] && work.seriesId === parts[1]
        : work.seriesId === value || fold(work.seriesTitle ?? "").includes(fold(value));
      default: return fold(fields).includes(fold(term.replace(/^"|"$/g, "")));
    }
  });
}

const sortValue: Record<ShelfListQuery["sort"], (card: ShelfCard) => string | number> = {
  saved: (card) => card.saved_at, published: (card) => card.published_at ?? 0, updated: (card) => card.updated_at ?? 0,
  title: (card) => card.title, author: (card) => card.author_name, length: (card) => card.text_length,
  size: (card) => card.logical_size, media: (card) => card.media_count, version: (card) => card.version_number,
  series_order: (card) => card.series_position ?? 0, relevance: () => 0,
};

export function compareDemoSort(left: string | number, right: string | number): number {
  return typeof left === "string" ? left.localeCompare(String(right), "ja") : left - Number(right);
}

export function demoShelfSearch(search: ShelfTextSearch, query: ShelfListQuery, person: ShelfEntityKey | null): Awaited<ReturnType<typeof shelfSearch>> {
  const sortable = sortValue[query.sort];
  const matches = matchingDemoShelfWorks(query.filter, person)
    .filter((work) => matchesText(work, search.text))
    .map(demoShelfCard)
    .sort((a, b) => (query.descending ? -1 : 1) * (compareDemoSort(sortable(a), sortable(b)) || a.id.localeCompare(b.id)));
  const start = query.after ? matches.findIndex((card) => card.id === query.after?.work) + 1 : query.offset ?? 0;
  const cards = matches.slice(start, start + query.limit);
  const last = cards[cards.length - 1];
  return {
    page: {
      items: cards.map((card) => card.id),
      next: last && start + cards.length < matches.length ? { value: sortable(last), work: last.id } : null,
      total: query.count ? matches.length : null,
    },
    intent: null, matches: [], cards,
  };
}
