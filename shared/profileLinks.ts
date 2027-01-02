/**
 * プロフィールのリンクから、抜き出し元の地の文を削る。
 *
 * プロフィールはリンクを文中に書く (`twitter【https://twitter.com/name】※進捗報告`)。
 * 抽出は次の空白までを取るので、かっこと後の文が URL に入る。文字列が違うため、
 * 同じアカウントがそのままのものと尾の付いたものの 2 回出る。
 */
export function cleanProfileLink(raw: string): string | null {
  const match = /^https?:\/\/\S+/.exec(raw.trim());
  if (!match) return null;
  // URL に含まれえない最初の文字で切る。全角かっこや日本語の文字は、地の文が
  // 続いたもの。
  let url = match[0].split(/[】【〕〔）（＞＜「」『』、。※\s]/)[0];
  // 末尾の閉じかっこや文の区切り記号も、アドレスの一部ではない。
  url = url.replace(/[)\]}>,.;:!?'"｝］〉》]+$/, "");
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** 書き方が違っても、同じアカウントなら同じリンク。 */
function profileLinkIdentity(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
    return `${host}${path}`;
  } catch {
    return url.toLowerCase();
  }
}

/** 地の文を取り除いた、重複のないプロフィールのリンク。 */
export function profileLinkList(rawLinks: string[], extra: string | null): string[] {
  const seen = new Map<string, string>();
  for (const candidate of [...rawLinks, ...(extra ? [extra] : [])]) {
    const url = cleanProfileLink(candidate);
    if (!url) continue;
    const identity = profileLinkIdentity(url);
    // 最初の短い形を残す。後から出るのは尾の付いたほう。
    const existing = seen.get(identity);
    if (!existing || url.length < existing.length) seen.set(identity, url);
  }
  return [...seen.values()];
}

/** 作者の画面に並べるリンク。取得元のページ自身は、見出しの「ブラウザで開く」と同じ行き先なので除く。 */
export function authorLinks(rawLinks: string[], sourcePage: string | null): string[] {
  const own = sourcePage && cleanProfileLink(sourcePage);
  return profileLinkList(rawLinks, null).filter((url) => !own || profileLinkIdentity(url) !== profileLinkIdentity(own));
}

/** リンクの行き先を短く見せる言葉。X は利用者名、ほかは道の部分。 */
export function profileLinkValue(url: string): string {
  try {
    const parsed = new URL(url);
    const path = decodeURIComponent(parsed.pathname).replace(/^\//, "").replace(/\/$/, "");
    if (/^(x\.com|twitter\.com)$/i.test(parsed.hostname.replace(/^www\./, "")) && path) return `@${path.split("/")[0]}`;
    return path ? path.replace(/^@/, "@") : parsed.hostname.replace(/^www\./, "");
  } catch { return url; }
}
