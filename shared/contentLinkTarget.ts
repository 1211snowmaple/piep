// 本文中のリンクが、取得元のどの作品・作者・シリーズを指すかを読む。
// 手元にあるかを調べて開く部分は、デスクトップと携帯でそれぞれ持つ。

/**
 * アプリ向けの `pixiv://` の宛先を、ブラウザで開ける `https://` の宛先に直す。
 * それ以外は前後の空白を除いてそのまま返す。
 */
export function normalizeContentLinkUrl(raw: string): string {
  const url = raw.trim();
  const deepLink = url.match(/^pixiv:\/\/(illusts?|novels?|users?)\/(\d+)\/?(\?[^#]*)?(#.*)?$/i);
  if (!deepLink) return url;
  const [, kind, id, query = "", fragment = ""] = deepLink;
  if (/^novels?$/i.test(kind)) {
    const extra = new URLSearchParams(query.slice(1)).toString();
    return `https://www.pixiv.net/novel/show.php?id=${id}${extra ? `&${extra}` : ""}${fragment}`;
  }
  const path = /^users?$/i.test(kind) ? `users/${id}` : `artworks/${id}`;
  return `https://www.pixiv.net/${path}${query}${fragment}`;
}

export function isSourceHost(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function sourcePath(pathname: string): string {
  return pathname.replace(/^\/(?:ja|en|ko|zh-cn|zh-tw)\//, "/");
}

function isSourceHttpsUrl(url: URL): boolean {
  return url.protocol === "https:" && !url.port && !url.username && !url.password;
}

function isWorkId(id: string | null | undefined): id is string {
  return typeof id === "string" && id.length >= 1 && id.length <= 20 && !/\D/.test(id);
}

export type WorkUrlTarget =
  | { source: "pixiv"; kind: "novel"; id: string }
  | { source: "fanbox"; kind: "post"; id: string };

/** 取得元の作品ページを判定する。アプリ向けのリンクは呼び出し側で正規化する。 */
export function classifyWorkUrl(url: URL): WorkUrlTarget | null {
  if (!isSourceHttpsUrl(url)) return null;
  const path = sourcePath(url.pathname).replace(/\/$/, "");

  if (isSourceHost(url.hostname, "pixiv.net")) {
    const id = path === "/novel/show.php"
      ? url.searchParams.get("id")
      : path.match(/^\/novels\/([^/]+)$/)?.[1];
    if (isWorkId(id)) return { source: "pixiv", kind: "novel", id };
  }

  if (isSourceHost(url.hostname, "fanbox.cc")) {
    const id = path.match(/^\/(?:@[^/]+\/)?posts\/([^/]+)$/)?.[1];
    if (isWorkId(id)) return { source: "fanbox", kind: "post", id };
  }

  return null;
}

export type ContentLinkTarget =
  | { kind: "work"; source: string; sourceId: string }
  | { kind: "person"; source: string; sourceKey: string }
  | { kind: "series"; source: string; sourceKey: string };

/** FANBOX の URL が指すクリエイター。 */
function fanboxCreator(url: URL): string | null {
  const host = url.hostname.replace(/^www\./, "");
  if (host.endsWith(".fanbox.cc")) return host.slice(0, -".fanbox.cc".length) || null;
  const inPath = url.pathname.match(/^\/@([^/]+)/);
  return inPath?.[1] ?? null;
}

/** 保存した本文のリンクが指す作品・作者・シリーズを読む。 */
export function contentLinkTarget(raw: string): ContentLinkTarget | null {
  let url: URL;
  try {
    url = new URL(normalizeContentLinkUrl(raw));
  } catch {
    return null;
  }
  // 取得元の内部リンクとして扱うのは、ブラウザで同じサービスへ安全に渡せる
  // 形だけ。`http:` や資格情報付きの見た目だけ FANBOX の URL を、手元の作品へ
  // 解決して本物らしく見せない。
  if (!isSourceHttpsUrl(url)) return null;
  const work = classifyWorkUrl(url);
  if (work) return { kind: "work", source: work.source, sourceId: work.id };
  const host = url.hostname.replace(/^www\./, "");

  if (host === "pixiv.net") {
    const series = url.pathname.match(/\/novel\/series\/(\d+)/);
    if (series) return { kind: "series", source: "pixiv", sourceKey: series[1] };
    const user = url.pathname.match(/^\/(?:[a-z]{2}\/)?users\/(\d+)/);
    if (user) return { kind: "person", source: "pixiv", sourceKey: user[1] };
    return null;
  }

  if (host === "fanbox.cc" || host.endsWith(".fanbox.cc")) {
    const creator = fanboxCreator(url);
    if (creator) return { kind: "person", source: "fanbox", sourceKey: creator };
    return null;
  }

  return null;
}
