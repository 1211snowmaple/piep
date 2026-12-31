import { SHELF_WORK_ID } from "@/services/shelfApi";
import type { SearchSuggestion } from "@/types/library";

type SearchSuggestionAction =
  | { kind: "navigate"; target: string }
  | { kind: "query"; query: string };

function quotedFilterValue(value: string) {
  // backend の検索文法には、わざと escape を設けていない。残り全部を飲み込む token を
  // 作るより、文字としての引用符を取り除くほうが安全。
  return `"${value.split('"').join("").trim()}"`;
}

/** 候補を選んだときに、その画面へ移るか、検索語にするか。 */
export function searchSuggestionAction(item: SearchSuggestion): SearchSuggestionAction {
  const source = item.source?.trim();
  const sourceKey = item.sourceKey?.trim();
  if (item.kind === "author" && source && sourceKey) {
    return { kind: "navigate", target: `/people/${encodeURIComponent(source)}/${encodeURIComponent(sourceKey)}` };
  }
  if (item.kind === "series" && source && sourceKey) {
    return { kind: "navigate", target: `/series/${encodeURIComponent(source)}/${encodeURIComponent(sourceKey)}` };
  }
  // 題の候補の `sourceKey` は棚の作品の ID（UUID）。
  if (item.kind === "title" && sourceKey && (/^\d+$/.test(sourceKey) || SHELF_WORK_ID.test(sourceKey))) {
    return { kind: "navigate", target: `/works/${sourceKey.toLowerCase()}` };
  }
  if (item.kind === "author") return { kind: "query", query: `author:${quotedFilterValue(item.label)}` };
  if (item.kind === "series") return { kind: "query", query: `series:${quotedFilterValue(item.label)}` };
  if (item.kind === "tag") return { kind: "query", query: `tag:${quotedFilterValue(item.label)}` };
  return { kind: "query", query: quotedFilterValue(item.label) };
}
