import { normalizeContentLinkUrl } from "@/features/browser/downloadCandidates";
import { brandGlyphElement, externalBrand } from "@/lib/providers";

type LocalAssetResolver = (path: string | null | undefined) => string | null;

// `style`/`svg`/`math` は、サニタイズした文字列を innerHTML に戻すと解釈が変わる。これは
// 典型的な mutation XSS の経路で、`style` 属性だけでも保存した内容をウィンドウ全体に
// 広げられる。保存した文書は第三者の HTML なので、すべて落とす。
const UNSAFE_ELEMENTS = "script, style, iframe, object, embed, form, link, base, meta, template, noscript, svg, math, portal, frame, frameset";
const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const MEDIA_ELEMENTS = new Set(["AUDIO", "VIDEO", "SOURCE", "TRACK"]);

function isLocalMediaSource(raw: string, tagName: string): boolean {
  try {
    const url = new URL(raw.trim());
    return (url.protocol === "asset:" && url.hostname === "localhost")
      || (url.protocol === "http:" && url.hostname === "asset.localhost")
      || (url.protocol === "data:" && (
        /^(?:audio|video)\//i.test(url.pathname)
        || (tagName === "TRACK" && /^text\/vtt[,;]/i.test(url.pathname))
      ));
  } catch {
    return false;
  }
}

interface PrepareDocumentOptions {
  /**
   * 地の文で書かれた URL をリンクにする。
   *
   * 保存した作品の URL がそもそもリンクかは、作者の書き方で決まる。FANBOX は 1 行に単独で
   * 書いた URL だけを埋め込みにするので、文中のものは文字として届き、文字のまま残る。
   * 元に忠実なので作品の詳細画面はそれでよいが、読んでいるときにたどれないアドレスは
   * 邪魔なだけ。
   */
  linkifyBareUrls?: boolean;
  /**
   * リンクをすべてカードではなく文字の並びとして描く。
   *
   * 章の最後の 1 本を見せるならカードがよい。説明文の大半はリンク (シリーズ・前の話・
   * 作者のほかのアカウント) で、そこにカードを積むと、読みに来た説明文自体より背が高くなる。
   */
  inlineLinks?: boolean;
  /** 作者が書いた「Nページへ」を残す。押したときの移動は、出す側の画面が受け持つ。 */
  pageJumps?: boolean;
}

/**
 * 地の文の中の素の URL。
 *
 * 日本語の約物は符号化せずにアドレスに入れられないので、文字クラスはそこで止まる。
 * そうしないと、読点が続く URL が文の残りを飲み込む。
 */
const BARE_URL = /https?:\/\/[^\s<>"'`、。，；：！？「」『』【】〈〉《》（）()[\]{}]+/g;

/** この中の文字にはリンクを付けない。引用であって、宛先ではない。 */
const NO_LINKIFY_INSIDE = new Set(["A", "CODE", "PRE", "KBD", "SAMP", "TEXTAREA"]);

function linkifyTextNodes(document: Document) {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const targets: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (!text.data || !/https?:\/\//i.test(text.data)) continue;
    let parent = text.parentElement;
    let skip = false;
    while (parent && parent !== document.body) {
      if (NO_LINKIFY_INSIDE.has(parent.tagName)) { skip = true; break; }
      parent = parent.parentElement;
    }
    if (!skip) targets.push(text);
  }

  for (const text of targets) {
    const fragment = document.createDocumentFragment();
    let lastIndex = 0;
    BARE_URL.lastIndex = 0;
    for (let match = BARE_URL.exec(text.data); match; match = BARE_URL.exec(text.data)) {
      // 末尾の文の区切り記号は地の文のもので、アドレスではない。
      const raw = match[0].replace(/[.,;:!?、。）)\]}>」』】]+$/, "");
      if (!raw) continue;
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        continue;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      fragment.append(text.data.slice(lastIndex, match.index));
      const anchor = document.createElement("a");
      anchor.href = raw;
      anchor.textContent = raw;
      fragment.append(anchor);
      lastIndex = match.index + raw.length;
    }
    if (lastIndex === 0) continue;
    fragment.append(text.data.slice(lastIndex));
    text.replaceWith(fragment);
  }
}

export function prepareDocumentHtml(
  html: string,
  resolveLocalAsset: LocalAssetResolver,
  options: PrepareDocumentOptions = {},
): string {
  if (!html.trim() || typeof DOMParser === "undefined") return html;

  const document = new DOMParser().parseFromString(html, "text/html");
  document.querySelectorAll(UNSAFE_ELEMENTS).forEach((node) => node.remove());
  document.body.querySelectorAll<HTMLElement>("*").forEach((node) => {
    for (const attribute of [...node.attributes]) {
      const name = attribute.name.toLowerCase();
      // メディアはアプリ内の参照元を残せる。遠隔の参照元は、保存した作品を開くだけで通信を
      // 起こす。画像は下で、呼び出し側の asset の解決だけを通して戻す。
      if (name === "src") {
        if (!MEDIA_ELEMENTS.has(node.tagName) || !isLocalMediaSource(attribute.value, node.tagName)) {
          node.removeAttribute(attribute.name);
        }
        continue;
      }
      // 下の URL の検査を通るのは anchor だけ。画像マップの area も移動できるので、href を
      // 検査せずに残すと javascript: のリンクなどが残る。保存された属性が、委譲した click
      // の handler を通じて、検査済みの href を上書きしてもいけない。
      if ((name === "href" && node.tagName !== "A") || name === "data-content-href"
        || name.startsWith("on") || name === "srcdoc" || name === "style" || name === "srcset" || name === "formaction" || name === "xlink:href") {
        node.removeAttribute(attribute.name);
        continue;
      }
      // URL に解決されるもので anchor の href でも画像の参照元でもないものは、属性ごとに
      // protocol を検査せず、落とす。
      if (/^(?:data-)?(?:action|background|ping|poster|codebase)$/.test(name)) {
        node.removeAttribute(attribute.name);
      }
    }
  });

  if (options.linkifyBareUrls) linkifyTextNodes(document);

  document.body.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((anchor) => {
    if (options.pageJumps && anchor.classList.contains("jump-link") && /^\d+$/.test(anchor.dataset.page ?? "")) return;
    // pixiv は自分の説明文に、アプリ向けの `pixiv://` の deep link を書く。ブラウザーは開けず、
    // protocol の検査がアドレスを消して anchor だけを残していた。リンクの見た目 (下線と青)
    // なのに、押しても何も起きない。指すのは小説・ユーザー・イラストなので、同じものの
    // 普通のアドレスに置き換える。
    const raw = normalizeContentLinkUrl(anchor.getAttribute("href") ?? "");
    let url: URL | null = null;
    try {
      url = new URL(raw);
    } catch {
      url = null;
    }
    if (!url || !SAFE_PROTOCOLS.has(url.protocol)) {
      // たどれる先が残っていない。href だけ外して anchor を残すのではなく、ほどく。
      // 行けないアドレスが、行けるように見えてはならない。
      anchor.replaceWith(...anchor.childNodes);
      return;
    }
    anchor.setAttribute("href", url.href);
    if (url.protocol === "http:" || url.protocol === "https:") {
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      if (options.inlineLinks) anchor.classList.add("novel-inline-link");
      else decorateDocumentLink(document, anchor, url);
    }
  });

  document.body.querySelectorAll<HTMLImageElement>("img").forEach((image) => {
    const localPath = image.dataset.localPath;
    if (localPath) {
      const resolved = resolveLocalAsset(localPath);
      if (resolved) image.src = resolved;
    }
    image.removeAttribute("data-local-path");
    image.setAttribute("loading", "lazy");
    image.setAttribute("decoding", "async");
    if (!image.alt) image.alt = "本文画像";
  });

  document.body.querySelectorAll<HTMLElement>("audio[data-local-path], video[data-local-path], source[data-local-path], track[data-local-path]").forEach((media) => {
    const resolved = resolveLocalAsset(media.dataset.localPath);
    if (resolved && isLocalMediaSource(resolved, media.tagName)) media.setAttribute("src", resolved);
    media.removeAttribute("data-local-path");
  });

  return document.body.innerHTML;
}

/** リンクカードの印。画面が使うのと同じ定義から作る。 */
function linkCardBrand(document: Document, url: URL): HTMLElement {
  const brand = externalBrand(url.href);
  const host = document.createElement("span");
  host.className = "link-card-brand";
  host.style.setProperty("--link-card-brand", brand.color);
  host.title = brand.label;
  host.append(brandGlyphElement(document, brand.brandGlyph));
  return host;
}

function decorateDocumentLink(document: Document, anchor: HTMLAnchorElement, url: URL) {
  const hostname = url.hostname.replace(/^www\./, "");
  const fanbox = hostname === "fanbox.cc" || hostname.endsWith(".fanbox.cc");
  const plainUrl = (anchor.textContent ?? "").trim();
  const isUrlOnly = /^https?:\/\/\S+$/i.test(plainUrl);

  if (!anchor.classList.contains("novel-link-card") && !isUrlOnly) {
    anchor.classList.add("novel-inline-link");
    return;
  }

  anchor.classList.add("novel-link-card");
  if (fanbox) anchor.classList.add("novel-link-card--fanbox");
  anchor.dataset.provider = externalBrand(url.href).provider ?? "web";

  const existingBrand = anchor.querySelector<HTMLElement>(".link-card-brand, .link-card-icon");
  if (existingBrand) existingBrand.replaceWith(linkCardBrand(document, url));

  if (!anchor.querySelector(".link-card-info")) {
    const title = plainUrl || url.href;
    anchor.replaceChildren();
    const brand = linkCardBrand(document, url);
    const info = document.createElement("span");
    info.className = "link-card-info";
    const titleNode = document.createElement("span");
    titleNode.className = "link-card-title";
    titleNode.textContent = title;
    const hostNode = document.createElement("span");
    hostNode.className = "link-card-host";
    hostNode.textContent = hostname;
    info.append(titleNode, hostNode);
    const arrow = document.createElement("span");
    arrow.className = "link-card-arrow";
    arrow.textContent = "↗";
    anchor.append(brand, info, arrow);
  } else if (!anchor.querySelector(".link-card-arrow")) {
    const arrow = document.createElement("span");
    arrow.className = "link-card-arrow";
    arrow.textContent = "↗";
    anchor.append(arrow);
  }
}

export function summaryText(value: string | null | undefined): string {
  if (!value) return "";
  const normalized = value
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\/(?:p|div|h[1-6]|li|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:(\d{1,7})|x([\da-f]{1,6}));/gi, (whole, decimal?: string, hex?: string) => {
      const code = decimal ? Number(decimal) : Number.parseInt(hex ?? "", 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    // 最後に戻す。先に戻すと、文字として書かれた「&lt;」まで記号に変わる。
    .replace(/&amp;/gi, "&")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return normalized;
}
