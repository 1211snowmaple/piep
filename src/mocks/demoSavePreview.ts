import type { FanboxPost, PixivNovel } from "@/features/browser/downloadCandidates";
import type { BrowserPageUsers, BrowserPageWorks } from "@/services/browserApi";
import { demoWorks } from "./demoData";

let embeddedUrl = "";

export function setDemoBrowserUrl(url: string) {
  embeddedUrl = url;
}

export function demoBrowserUrl() {
  return embeddedUrl;
}

export function demoBrowserWorks(source: "pixiv" | "fanbox"): BrowserPageWorks {
  return {
    url: embeddedUrl,
    works: demoWorks.filter((work) => work.source === source).slice(0, 4).map((work, index) => ({
      sourceId: work.sourceId, title: work.title, author: work.authorName, saved: index === 2,
    })),
    truncated: false,
  };
}

export function demoBrowserUsers(source: "pixiv" | "fanbox"): BrowserPageUsers {
  const authors = new Map(demoWorks.filter((work) => work.source === source).map((work) => [work.authorId, work.authorName]));
  return {
    url: embeddedUrl,
    users: [...authors].map(([userId, name]) => ({ userId, name, watched: false })),
    truncated: false,
  };
}

export function demoPixivCandidates(kind: "work" | "series" | "author", key: string): PixivNovel[] {
  return demoWorks.filter((work) => work.source === "pixiv" && (
    kind === "work" ? work.sourceId === key : kind === "series" ? work.seriesId === key : work.authorId === key
  )).map((work) => ({
    id: work.sourceId, title: work.title, characterCount: work.textLength, createDate: work.sourceCreatedAt ?? work.savedAt,
    user: { id: work.authorId, name: work.authorName }, tags: work.tags,
    seriesNavigation: work.seriesId && work.seriesTitle ? { seriesId: work.seriesId, seriesTitle: work.seriesTitle } : undefined,
  }));
}

export function demoFanboxCandidates(kind: "work" | "author", key: string): FanboxPost[] {
  return demoWorks.filter((work) => work.source === "fanbox" && (kind === "work" ? work.sourceId === key : work.authorId === key))
    .map((work) => ({
      id: work.sourceId, title: work.title, type: work.contentType, publishedDatetime: work.sourceCreatedAt ?? work.savedAt,
      user: { userId: work.authorId, name: work.authorName }, tags: work.tags, creatorId: work.authorId,
    }));
}
