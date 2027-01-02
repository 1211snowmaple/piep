import { useBackLayer } from "./backLayer";
import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icons } from "./icons";

/** 開いている面の下になる所。面を閉じるまで押せないようにする。 */
const BENEATH = ".app-shell, .reader-overlay, .selection-bar, .filter-layer";

/**
 * 下から出る面。広い画面では中央の窓になる。
 * 閉じる・戻る・Escape・外側を押すのどれでも閉じ、開く前に押していた所へ戻る。
 * 作品の画面の上でも開くので、キーは窓より先に受け取って下の面へ渡さない。
 */
export function Sheet({ title, onClose, children, footer, className }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; className?: string }) {
  const sheet = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useBackLayer(true, onClose);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const beneath = [...document.querySelectorAll(BENEATH)].filter((element) => !element.hasAttribute("inert") && !element.contains(sheet.current));
    for (const element of beneath) element.setAttribute("inert", "");
    sheet.current?.focus({ preventScroll: true });

    const keys = (event: KeyboardEvent) => {
      // 上に別の面が重なっている間は、そちらに任せる。
      if (sheet.current?.closest("[inert]")) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); close.current(); return; }
      if (event.key !== "Tab" || !sheet.current) return;
      event.stopImmediatePropagation();
      const stops = [...sheet.current.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]")];
      if (!stops.length) { event.preventDefault(); return; }
      const edge = event.shiftKey ? stops[0] : stops[stops.length - 1];
      if (document.activeElement !== edge && sheet.current.contains(document.activeElement) && document.activeElement !== sheet.current) return;
      if (document.activeElement === sheet.current && !event.shiftKey) return;
      event.preventDefault();
      (event.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
    };
    window.addEventListener("keydown", keys, true);
    return () => {
      window.removeEventListener("keydown", keys, true);
      for (const element of beneath) element.removeAttribute("inert");
      previous?.focus({ preventScroll: true });
    };
  }, []);

  // キーボードが出ると面が縮む。打っている欄を、縮んだ面の中の見える所へ送る。
  useEffect(() => {
    let frame = 0;
    const show = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const field = document.activeElement;
        if (field instanceof HTMLElement && field.matches("input, textarea") && sheet.current?.contains(field)) field.scrollIntoView({ block: "center" });
      });
    };
    window.addEventListener("piep-keyboard", show);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("piep-keyboard", show); };
  }, []);

  return createPortal(<div className="filter-layer">
    <button type="button" className="filter-scrim" tabIndex={-1} aria-label={`${title}を閉じる`} onClick={onClose} />
    <aside className={className ? `filter-sheet ${className}` : "filter-sheet"} ref={sheet} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}>
      <span className="filter-grab" aria-hidden="true" />
      <header className="filter-header"><h2>{title}</h2><button type="button" className="icon-button" aria-label="閉じる" onClick={onClose}><Icons.cancel aria-hidden="true" /></button></header>
      <div className="filter-body">{children}</div>
      {footer && <footer className="filter-footer">{footer}</footer>}
    </aside>
  </div>, document.body);
}
