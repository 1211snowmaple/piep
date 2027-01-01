import { externalBrand } from "./brand/links";
import type { BrandGlyph as Glyph } from "./brand/providers";
import "./design/provider-mark.css";

/* 保存した本文の中のリンク。デスクトップ版と携帯の読む画面が、同じ組み立てと見た目で出す
   （見た目は design/content-blocks.css）。 */

/**
 * 地の文の中の素の URL。
 *
 * 日本語の約物は符号化せずにアドレスに入れられないので、文字クラスはそこで止まる。
 * そうしないと、読点が続く URL が文の残りを飲み込む。
 */
const BARE_URL = /https?:\/\/[^\s<>"'`、。，；：！？「」『』【】〈〉《》（）()[\]{}]+/g;

/** この中の文字にはリンクを付けない。引用であって、宛先ではない。 */
const NO_LINKIFY_INSIDE = new Set(["A", "CODE", "PRE", "KBD", "SAMP", "TEXTAREA"]);

/** 地の文で書かれた URL をリンクにする。 */
export function linkifyBareUrls(root: HTMLElement) {
  const document = root.ownerDocument;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const targets: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (!text.data || !/https?:\/\//i.test(text.data)) continue;
    let parent = text.parentElement;
    let skip = false;
    while (parent && parent !== root) {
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

/** 図の markup。React ではなく DOM を組む場所で使う。 */
function brandGlyphElement(document: Document, glyph: Glyph): HTMLElement {
  const host = document.createElement("span");
  host.className = "brand-word-glyph";
  if (glyph.kind === "word") {
    if (glyph.wide) host.dataset.wide = "true";
    // 字数を持たせる。CSS は文字を数えられないので、2文字の印を正方形へ
    // 収めるための手がかりをここで渡す。
    host.dataset.chars = String([...glyph.text].length);
    host.textContent = glyph.text;
    return host;
  }
  host.classList.add("brand-word-glyph--pixiv");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 18 18");
  svg.setAttribute("role", "presentation");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", glyph.d);
  svg.append(path);
  host.append(svg);
  return host;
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

/** 本文のリンクの見た目を決める。埋め込みと、URL だけの行はカード、ほかは文字のまま。 */
export function decorateContentLink(anchor: HTMLAnchorElement, url: URL) {
  const document = anchor.ownerDocument;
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
