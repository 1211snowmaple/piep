import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatNumber } from "@shared/format";
import { Icons } from "./icons";
import { getOfflineAsset, getOfflinePage, pcErrorMessage, type PcPage, type PcWork } from "./pcApi";
import { Sheet } from "./Sheet";
import { connectedShelf, connectedShelfKey, NO_SHELF, openShelfWork, shelfImageUrl, shelfPage } from "./shelf";

interface WorkImage {
  id: number;
  source: () => string | Promise<string>;
}

/** 本文に出てくる順の、画像の番号。同じ画像は一度だけ数える。 */
export function imagesInPage(html: string): number[] {
  const body = new DOMParser().parseFromString(html, "text/html").body;
  return [...body.querySelectorAll<HTMLElement>("img[data-asset-id]")].map((image) => image.dataset.assetId ?? "").filter((id) => /^\d+$/.test(id)).map(Number);
}

async function readImages(work: PcWork, offline: boolean): Promise<WorkImage[]> {
  const library = connectedShelf();
  if (!offline && !library) throw NO_SHELF;
  const opened = offline ? null : await openShelfWork(library!, work);
  const found = new Map<number, WorkImage>();
  for (let page = 0, pageCount = 1; page < pageCount; page += 1) {
    const next: PcPage & { generation?: string } = await (opened ? shelfPage(opened, page) : getOfflinePage(work, page));
    pageCount = next.pageCount;
    for (const id of imagesInPage(next.html)) {
      if (!found.has(id)) found.set(id, { id, source: () => {
        if (!opened) return getOfflineAsset(work.id, id, next.generation!).then((asset) => `data:${asset.mimeType};base64,${asset.base64}`);
        const url = shelfImageUrl(opened, id);
        if (!url) throw NO_SHELF;
        return url;
      } });
    }
  }
  return [...found.values()];
}

/** 作品の挿絵の一覧。開いたときだけ本文を読み、画像は見えた物から取りに行く。 */
export function WorkImages({ work, offline, onClose }: { work: PcWork; offline: boolean; onClose: () => void }) {
  const images = useQuery({ queryKey: ["work-images", offline ? "offline" : connectedShelfKey(), work.id, work.snapshotId, work.editId], queryFn: () => readImages(work, offline) });
  const [shown, setShown] = useState<number | null>(null);
  const count = images.data?.length;
  return <>
    <Sheet title={count ? `画像 ${formatNumber(count)}枚` : "画像"} className="images-sheet" onClose={onClose}>
      {images.error ? <div className="revision-state" role="alert"><p>{pcErrorMessage(images.error)}</p><button type="button" className="quiet-button" onClick={() => void images.refetch()}>再試行</button></div>
        : !images.data ? <p className="revision-state" role="status">画像を調べています</p>
          : images.data.length === 0 ? <p className="revision-state">本文に画像はありません</p>
            : <ol className="image-grid">{images.data.map((image, index) => <li key={image.id}><button type="button" aria-label={`画像${index + 1}を開く`} onClick={() => setShown(index)}><LazyImage image={image} alt="" /></button></li>)}</ol>}
    </Sheet>
    {shown !== null && images.data && <ImageViewer images={images.data} start={shown} onClose={() => setShown(null)} />}
  </>;
}

/** 近づいてから取りに行く画像。取れなければ、その場所に示す。 */
function LazyImage({ image, alt }: { image: WorkImage; alt: string }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [state, setState] = useState<{ src: string | null; failed: boolean }>({ src: null, failed: false });
  useEffect(() => {
    let alive = true;
    const load = () => void Promise.resolve().then(image.source).then((src) => { if (alive) setState({ src, failed: false }); }, () => { if (alive) setState({ src: null, failed: true }); });
    if (typeof IntersectionObserver === "undefined") load();
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer?.disconnect();
      load();
    }, { rootMargin: "50%" });
    if (frame.current) observer?.observe(frame.current);
    return () => { alive = false; observer?.disconnect(); };
  }, [image]);
  return <span ref={frame} className="lazy-image">
    {state.failed ? <span className="lazy-image-failed" role="img" aria-label="画像を読み込めません"><Icons.warning aria-hidden="true" /></span>
      : state.src && <img src={state.src} alt={alt} decoding="async" draggable={false} onError={() => setState({ src: null, failed: true })} />}
  </span>;
}

/** 画面いっぱいの画像。横へ送ると前後の画像に替わる。 */
function ImageViewer({ images, start, onClose }: { images: WorkImage[]; start: number; onClose: () => void }) {
  const strip = useRef<HTMLDivElement>(null);
  const viewer = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(start);
  const current = useRef(start);
  const close = useRef(onClose);
  close.current = onClose;
  const go = (next: number) => { strip.current?.scrollTo({ left: next * strip.current.clientWidth, behavior: "smooth" }); };
  const goRef = useRef(go);
  goRef.current = go;

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const beneath = document.querySelector(".filter-layer");
    beneath?.setAttribute("inert", "");
    const row = strip.current;
    if (row) row.scrollLeft = current.current * row.clientWidth;
    viewer.current?.focus({ preventScroll: true });
    // 向きを変えても、見ている画像を保つ。
    const resize = typeof ResizeObserver === "undefined" || !row ? null : new ResizeObserver(() => { row.scrollLeft = current.current * row.clientWidth; });
    if (row) resize?.observe(row);
    const backWindow = window as Window & { piepAndroidSortBack?: () => boolean };
    const outer = backWindow.piepAndroidSortBack;
    backWindow.piepAndroidSortBack = () => { close.current(); return true; };
    const keys = (event: KeyboardEvent) => {
      if (!["Escape", "ArrowLeft", "ArrowRight", "Tab"].includes(event.key)) return;
      event.stopImmediatePropagation();
      if (event.key === "Tab") {
        const buttons = [...viewer.current?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? []];
        const at = buttons.indexOf(document.activeElement as HTMLElement);
        event.preventDefault();
        buttons[(at + (event.shiftKey ? buttons.length - 1 : 1) + buttons.length) % buttons.length]?.focus();
        return;
      }
      event.preventDefault();
      if (event.key === "Escape") close.current();
      else goRef.current(current.current + (event.key === "ArrowRight" ? 1 : -1));
    };
    window.addEventListener("keydown", keys, true);
    return () => {
      resize?.disconnect();
      if (outer) backWindow.piepAndroidSortBack = outer; else delete backWindow.piepAndroidSortBack;
      window.removeEventListener("keydown", keys, true);
      beneath?.removeAttribute("inert");
      opener?.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(<div className="image-viewer" ref={viewer} tabIndex={-1} role="dialog" aria-modal="true" aria-label="画像">
    <header>
      <button type="button" className="viewer-button" aria-label="閉じる" onClick={onClose}><Icons.cancel aria-hidden="true" /></button>
      <span aria-live="polite">{index + 1} / {images.length}</span>
      <span className="viewer-steps">
        <button type="button" className="viewer-button" aria-label="前の画像" disabled={index === 0} onClick={() => go(index - 1)}><Icons.previous aria-hidden="true" /></button>
        <button type="button" className="viewer-button" aria-label="次の画像" disabled={index === images.length - 1} onClick={() => go(index + 1)}><Icons.next aria-hidden="true" /></button>
      </span>
    </header>
    <div className="viewer-strip" ref={strip} onScroll={(event) => {
      const row = event.currentTarget;
      if (!row.clientWidth) return;
      const next = Math.min(images.length - 1, Math.max(0, Math.round(row.scrollLeft / row.clientWidth)));
      current.current = next;
      setIndex(next);
    }}>{images.map((image, at) => <div key={image.id} aria-hidden={at !== index}><LazyImage image={image} alt={`画像${at + 1}`} /></div>)}</div>
  </div>, document.body);
}
