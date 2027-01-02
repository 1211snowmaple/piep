import { isSourceHost, normalizeContentLinkUrl, sourcePath } from "./contentLinkTarget";

/** ページ番号（`?p=`）で続きを開ける pixiv の一覧。分からないページは送らない。 */
const PAGED_PIXIV_LISTS = [
  /^\/tags\/[^/]+\/novels\/?$/,
  /^\/users\/\d+\/bookmarks\/novels(?:\/[^/]+)?\/?$/,
  /^\/novel\/bookmark\.php$/,
  /^\/(?:novel\/)?bookmark_new(?:_r18)?\.php$/,
  /^\/novel\/ranking\.php$/,
  /^\/users\/\d+\/following\/?$/,
];

function read(url: string): URL | null {
  try { return new URL(normalizeContentLinkUrl(url)); } catch { return null; }
}

/** 一覧の何ページ目か。URL に無ければ 1 ページ目である。 */
export function listPageNumber(url: string): number {
  const value = read(url)?.searchParams.get("p") ?? "";
  const page = /^\d{1,6}$/.test(value) ? Number(value) : 1;
  return page >= 1 ? page : 1;
}

/** 一覧の指定のページの URL。続きの開き方が分かっている一覧でなければ null。 */
export function pagedListUrl(url: string, page: number): string | null {
  const parsed = read(url);
  if (parsed?.protocol !== "https:" || !isSourceHost(parsed.hostname, "pixiv.net")) return null;
  const path = sourcePath(parsed.pathname);
  if (!PAGED_PIXIV_LISTS.some((pattern) => pattern.test(path))) return null;
  parsed.searchParams.set("p", String(page));
  return parsed.href;
}

/** 一覧の次のページの URL。 */
export const nextPagedListUrl = (url: string): string | null => pagedListUrl(url, listPageNumber(url) + 1);

/** 二つの URL が、ページの番号だけが違う同じ一覧か。 */
export function sameList(left: string, right: string): boolean {
  const key = (url: string) => {
    const parsed = read(url);
    if (!parsed) return null;
    parsed.searchParams.delete("p");
    return `${parsed.hostname}${sourcePath(parsed.pathname)}${parsed.search}`;
  };
  const first = key(left);
  return first !== null && first === key(right);
}
