import pageWorksScript from "../../src-tauri/src/auth/page_works.js?raw";
import { classifyWorkUrl, isSourceHost } from "@shared/contentLinkTarget";

export type BrowserSource = "pixiv" | "fanbox";

export interface BrowserState {
  url: string;
  back: boolean;
  forward: boolean;
  loading: boolean;
  failed: boolean;
}

/** 取得元のページを見せる、ネイティブの側の WebView。場所は端末の画素で渡す。 */
export interface NativeBrowser {
  open: (url: string) => void;
  place: (left: number, top: number, width: number, height: number) => void;
  show: (visible: boolean) => void;
  back: () => void;
  forward: () => void;
  reload: () => void;
  read: (expression: string) => void;
}

type BrowserWindow = Window & {
  piepAndroidBrowser?: NativeBrowser;
  piepAndroidBrowserState?: (state: BrowserState) => void;
  piepAndroidBrowserRead?: (value: unknown) => void;
};
const browserWindow = window as BrowserWindow;

/** 画面を離れても、取得元ごとに見ていたページへ戻る。 */
const lastUrl: Partial<Record<BrowserSource, string>> = {};
let shownUrl = "";

/** 取得元の、最後に見ていたページを開く。もう出ていれば、読み込み直さずにそのまま使う。 */
export function openSource(source: BrowserSource): void {
  const url = lastUrl[source] ?? sourceHome[source];
  if (shownUrl !== url) nativeBrowser()?.open(url);
}

/** 次にこの取得元を開いたときに出すページを決める。 */
export function setSourcePage(source: BrowserSource, url: string): void { lastUrl[source] = url; }

export const nativeBrowser = () => browserWindow.piepAndroidBrowser ?? null;

export const sourceHome: Record<BrowserSource, string> = {
  pixiv: "https://www.pixiv.net/novel/",
  fanbox: "https://www.fanbox.cc/",
};
const sourceDomain: Record<BrowserSource, string> = { pixiv: "pixiv.net", fanbox: "fanbox.cc" };

export function isSourcePage(source: BrowserSource, url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" && isSourceHost(hostname, sourceDomain[source]);
  } catch { return false; }
}

export interface PageWork {
  source: BrowserSource;
  sourceId: string;
  title: string;
  author: string;
}
export interface PageWorks {
  /** 読み取ったページ。 */
  url: string;
  works: PageWork[];
  /** 開いているページそのものの作品。一覧のページでは無い。 */
  current: string | null;
  truncated: boolean;
}

/** 一度に読み取る数。サーバーへ一度に頼める数（`MAX_WORK_KEYS`）と同じ。 */
export const MAX_PAGE_WORKS = 300;

const label = (value: unknown) => typeof value === "string"
  // oxlint-disable-next-line no-control-regex
  ? [...value.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim()].slice(0, 200).join("") : "";

/**
 * ページから戻った値を検査する。ページの中身は信用しない。使うのは、許可した取得元の作品の
 * 数字の ID と、文字として出す題と作者だけ。
 */
export function parsePageWorks(source: BrowserSource, value: unknown): PageWorks | null {
  if (!value || typeof value !== "object") return null;
  const { url, title, rows } = value as { url?: unknown; title?: unknown; rows?: unknown };
  if (typeof url !== "string" || !isSourcePage(source, url) || !Array.isArray(rows)) return null;
  const found = new Map<string, PageWork>();
  const idOf = (href: unknown) => {
    if (typeof href !== "string") return null;
    try {
      const work = classifyWorkUrl(new URL(href));
      return work?.source === source ? work.id : null;
    } catch { return null; }
  };
  const current = idOf(url);
  if (current) found.set(current, { source, sourceId: current, title: label(title), author: "" });
  let truncated = false;
  for (const row of rows as unknown[]) {
    if (!row || typeof row !== "object") continue;
    const { href, title: rowTitle, author } = row as Record<string, unknown>;
    const id = idOf(href);
    if (!id || found.has(id)) continue;
    if (found.size === MAX_PAGE_WORKS) { truncated = true; break; }
    found.set(id, { source, sourceId: id, title: label(rowTitle), author: label(author) });
  }
  return { url, works: [...found.values()], current, truncated };
}

const READ_LIMIT_MS = 10_000;

/** 表示中のページから作品を読み取る。読み込み済みの文書を読むだけで、取得元への通信は増えない。 */
export function readPageWorks(source: BrowserSource): Promise<PageWorks | null> {
  const browser = nativeBrowser();
  if (!browser) return Promise.resolve(null);
  return new Promise((resolve) => {
    const finish = (value: PageWorks | null) => {
      window.clearTimeout(timer);
      delete browserWindow.piepAndroidBrowserRead;
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), READ_LIMIT_MS);
    browserWindow.piepAndroidBrowserRead = (value) => finish(parsePageWorks(source, value));
    browser.read(`({ url: location.href, title: document.title, rows: ${pageWorksScript.trim().replace(/;$/, "")} })`);
  });
}

export function onBrowserState(listener: (state: BrowserState) => void): () => void {
  browserWindow.piepAndroidBrowserState = (state) => {
    shownUrl = state.failed ? "" : state.url;
    if (!state.failed) for (const source of ["pixiv", "fanbox"] as const) if (isSourcePage(source, state.url)) lastUrl[source] = state.url;
    listener(state);
  };
  return () => { delete browserWindow.piepAndroidBrowserState; };
}
