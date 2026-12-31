/** 取得元にある、作品・作者・シリーズのページ。知らない取得元なら null。 */
export function sourcePageUrl(source: string, key: string, kind?: string, creatorId?: string | null): string | null {
  const person = kind === "author" || kind === "person";
  if (source === "pixiv") {
    if (person) return `https://www.pixiv.net/users/${key}`;
    if (kind === "series") return `https://www.pixiv.net/novel/series/${key}`;
    return `https://www.pixiv.net/novel/show.php?id=${key}`;
  }
  if (source === "fanbox") {
    if (person) return `https://www.fanbox.cc/@${key}`;
    if (creatorId) return `https://www.fanbox.cc/@${creatorId}/posts/${key}`;
    return `https://www.fanbox.cc/posts/${key}`;
  }
  return null;
}
