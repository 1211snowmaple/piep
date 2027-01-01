import DOMPurify from "dompurify";
import { decorateContentLink, linkifyBareUrls } from "@shared/contentCards";
import { normalizeContentLinkUrl } from "./contentLinks";

function safeHtml(source: string): string {
  return DOMPurify.sanitize(source, {
    ALLOWED_TAGS: ["p", "br", "h1", "h2", "h3", "ruby", "rt", "rp", "span", "strong", "em", "b", "i", "u", "s", "blockquote", "figure", "figcaption", "img", "hr", "a", "div", "ul", "ol", "li", "code", "pre"],
    ALLOWED_URI_REGEXP: /^(?:https?:\/\/|pixiv:\/\/(?:novels?|users?)\/\d+\/?$)/i,
    ALLOWED_ATTR: ["class", "alt", "data-asset-id", "data-page", "href", "width", "height"],
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form", "svg", "math", "template"],
  });
}

export function safePageHtml(source: string): string {
  const holder = document.createElement("div");
  holder.innerHTML = safeHtml(source);
  linkifyBareUrls(holder);
  for (const anchor of holder.querySelectorAll<HTMLAnchorElement>("a")) {
    const page = anchor.dataset.page;
    if (anchor.classList.contains("jump-link") && page && /^\d+$/.test(page)) {
      anchor.setAttribute("href", "#");
      continue;
    }
    const href = normalizeContentLinkUrl(anchor.getAttribute("href") ?? "");
    anchor.removeAttribute("data-page");
    if (/^https?:\/\//i.test(href) && URL.canParse(href)) {
      anchor.setAttribute("href", href);
      decorateContentLink(anchor, new URL(href));
    } else anchor.removeAttribute("href");
  }
  return holder.innerHTML;
}

/** 取得元から本文を受け取れなかった作品か。画像だけの作品は本文がある。 */
export function isBlankDocument(page: { html: string; pageCount: number }): boolean {
  return page.pageCount <= 1 && !page.html.trim();
}

/** 紙に出す本文。無いときは、白い紙の代わりに理由を出す。 */
export function readerPageHtml(page: { html: string; pageCount: number }): string {
  return isBlankDocument(page)
    ? '<p class="reader-blank"><b>本文はありません</b>取得元の公開範囲などにより、保存したときに本文を受け取れませんでした。</p>'
    : safePageHtml(page.html);
}

function missingImage(image: HTMLImageElement): HTMLElement {
  const message = document.createElement("span");
  message.className = "reader-missing-image";
  message.setAttribute("role", "alert");
  message.textContent = `画像を読み込めません（${image.alt || "本文画像"}）`;
  image.replaceWith(message);
  return message;
}

// サーバーが変換結果を使い回す幅と同じ段。
const illustrationWidths = [720, 1080, 1600, 2160];
const unsizedWorkers = 4;
// 一画面と少し先まで近づいたら取り始める。指で弾いても白い枠を見ないで済む距離。
const nearViewport = "150% 0px";

function illustrationWidth(root: HTMLElement): number {
  // 余白を除いた本文の幅。縦の画面でも 1 段上の大きさを取りに行かない。
  const column = root.querySelector<HTMLElement>(".online-document")?.clientWidth || root.clientWidth;
  const wanted = column * window.devicePixelRatio;
  return illustrationWidths.find((width) => width >= wanted) ?? illustrationWidths[illustrationWidths.length - 1];
}

/** 届く前から枠の高さを決める。本文が先に出ても、読む位置がずれない。 */
function reserveSpace(image: HTMLImageElement): boolean {
  const width = Number(image.getAttribute("width"));
  const height = Number(image.getAttribute("height"));
  if (!(width > 0 && height > 0)) {
    image.removeAttribute("width");
    image.removeAttribute("height");
    return false;
  }
  image.style.width = `${width}px`;
  image.style.aspectRatio = `${width} / ${height}`;
  return true;
}

/**
 * 枠を取ったり、縦横の分からない絵が届いたりして背が変わっても、読んでいる行を動かさない。
 *
 * 画面より上の絵が伸びた分だけ、描く前に同じコマで送る。ブラウザーの位置合わせは、続けて届く絵で
 * 外れるので使わない。戻り値は、絵の代わりに置いた物へ見る相手を替える。
 */
function holdPlace(images: HTMLImageElement[], scroller: HTMLElement | null, isCancelled: () => boolean, onChange?: () => void): (image: HTMLImageElement, standIn: HTMLElement) => void {
  if (!scroller || !images.length || typeof ResizeObserver === "undefined") return () => {};
  const slots = images.map((image) => ({ node: image as HTMLElement, height: image.getBoundingClientRect().height }));
  scroller.style.setProperty("overflow-anchor", "none");
  const observer = new ResizeObserver(() => {
    if (isCancelled()) { observer.disconnect(); return; }
    const edge = scroller.getBoundingClientRect().top;
    let grown = 0;
    let above = 0;
    for (const slot of slots) {
      const box = slot.node.getBoundingClientRect();
      const change = box.height - slot.height;
      if (change && box.top - grown + slot.height <= edge) above += change;
      grown += change;
      slot.height = box.height;
    }
    if (above) scroller.scrollTop += above;
    if (grown) onChange?.();
  });
  for (const slot of slots) observer.observe(slot.node);
  return (image, standIn) => {
    const slot = slots.find((item) => item.node === image);
    if (!slot) return;
    slot.node = standIn;
    observer.observe(standIn);
  };
}

/**
 * 本文の挿絵を埋める。本文の表示は待たせない。
 *
 * 縦横の分かる絵は枠だけ先に取り、画面に近づいてから取りに行く。ページの全部を
 * 一度に取ると、見ていない絵の通信が本文や次のページの要求まで詰まらせる。
 * 縦横を返さない古いサーバーでは位置が決まらないので、今までどおり順に取りに行く。
 */
export async function fillDocumentImages({ root, scroller, source, isCancelled, isSnapshotChange, onSnapshotChanged, onChange }: {
  root: HTMLElement;
  scroller: HTMLElement | null;
  source: (assetId: number, width: number) => string | Promise<string>;
  isCancelled: () => boolean;
  isSnapshotChange: (error: unknown) => boolean;
  onSnapshotChanged: () => void;
  onChange?: () => void;
}): Promise<void> {
  const images = [...root.querySelectorAll<HTMLImageElement>(".online-document img")];
  if (!images.length) return;
  const width = illustrationWidth(root);
  const unsized: HTMLImageElement[] = [];
  // 枠を取る前の高さから見るので、枠を取った分のずれも補う。
  const replaced = holdPlace(images, scroller, isCancelled, onChange);
  const fail = (image: HTMLImageElement) => replaced(image, missingImage(image));
  const load = async (image: HTMLImageElement) => {
    let src: string;
    try {
      src = await source(Number(image.dataset.assetId), width);
    } catch (error) {
      if (isCancelled()) return;
      if (isSnapshotChange(error)) { onSnapshotChanged(); return; }
      fail(image);
      onChange?.();
      return;
    }
    if (isCancelled() || !image.isConnected) return;
    image.addEventListener("load", () => { image.classList.remove("reader-image-waiting"); onChange?.(); }, { once: true });
    image.addEventListener("error", () => { fail(image); onChange?.(); }, { once: true });
    image.decoding = "async";
    image.src = src;
    image.removeAttribute("data-asset-id");
    onChange?.();
  };
  const observer = scroller ? new IntersectionObserver((entries) => {
    if (isCancelled()) { observer?.disconnect(); return; }
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer?.unobserve(entry.target);
      void load(entry.target as HTMLImageElement);
    }
  }, { root: scroller, rootMargin: nearViewport }) : null;
  for (const image of images) {
    // 棚の本文は画像を 0 から数える。空や数でない番号は断る。
    const raw = image.dataset.assetId ?? "";
    const id = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(id)) { fail(image); continue; }
    image.classList.add("reader-image-waiting");
    if (reserveSpace(image) && observer) observer.observe(image);
    else unsized.push(image);
  }
  let next = 0;
  const work = async () => {
    while (!isCancelled() && next < unsized.length) await load(unsized[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(unsizedWorkers, unsized.length) }, work));
}

/** 上の帯に隠れる高さ。送った先はこの下に出す。 */
export const coveredTop = (viewport: HTMLElement): number => Number.parseFloat(getComputedStyle(viewport).scrollPaddingTop) || 0;
