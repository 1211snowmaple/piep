import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icons } from "./icons";

type BackWindow = Window & { piepAndroidSortBack?: () => boolean };

/** 開いている面の下になる所。面を閉じるまで押せないようにする。 */
const BENEATH = ".app-shell, .work-detail-overlay, .selection-bar";

/**
 * 下から出る面。広い画面では中央の窓になる。
 * 閉じる・戻る・Escape・外側を押すのどれでも閉じ、開く前に押していた所へ戻る。
 * 作品の詳細の上でも開くので、キーは窓より先に受け取って下の面へ渡さない。
 */
export function Sheet({ title, onClose, children, footer, className }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; className?: string }) {
  const sheet = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const beneath = [...document.querySelectorAll(BENEATH)].filter((element) => !element.hasAttribute("inert"));
    for (const element of beneath) element.setAttribute("inert", "");
    sheet.current?.focus({ preventScroll: true });

    const backWindow = window as BackWindow;
    const outer = backWindow.piepAndroidSortBack;
    const back = () => { close.current(); return true; };
    backWindow.piepAndroidSortBack = back;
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
      if (backWindow.piepAndroidSortBack === back) { if (outer) backWindow.piepAndroidSortBack = outer; else delete backWindow.piepAndroidSortBack; }
      window.removeEventListener("keydown", keys, true);
      for (const element of beneath) element.removeAttribute("inert");
      previous?.focus({ preventScroll: true });
    };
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
