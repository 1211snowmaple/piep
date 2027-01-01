import { useEffect } from "react";

const RESTORE_MS = 4_000;

interface Entry { y?: number }

/**
 * 「戻る」「進む」と再読込で、読んでいた位置に戻す。
 *
 * 位置は履歴の項目ごとに覚える。ブラウザの復元は中身を読み込む前に働き、長い記録では先頭に戻るため、
 * 中身が足りるまで待ってから戻す。利用者が動かしたら、そこでやめる。
 */
export function useScrollMemory(): void {
  useEffect(() => {
    const before = window.history.scrollRestoration;
    window.history.scrollRestoration = "manual";
    let stop: (() => void) | null = null;
    let timer = 0;
    const save = () => {
      if (stop) return;
      window.history.replaceState({ ...(window.history.state as Entry | null), y: Math.round(window.scrollY) }, "");
    };
    const restore = () => {
      stop?.();
      window.clearTimeout(timer);
      const y = (window.history.state as Entry | null)?.y ?? 0;
      const move = () => {
        window.scrollTo({ top: y });
        if (Math.abs(window.scrollY - y) < 2) stop?.();
      };
      const watch = new ResizeObserver(move);
      const gestures = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
      const end = () => {
        watch.disconnect();
        window.clearTimeout(limit);
        gestures.forEach((name) => window.removeEventListener(name, end, true));
        stop = null;
      };
      const limit = window.setTimeout(end, RESTORE_MS);
      stop = end;
      gestures.forEach((name) => window.addEventListener(name, end, true));
      // 前のページがまだ残っているうちに、高さが足りると見誤らない。
      window.requestAnimationFrame(() => { if (stop === end) { watch.observe(document.body); move(); } });
    };
    const onScroll = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(save, 120);
    };
    restore();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("popstate", restore);
    return () => {
      stop?.();
      window.clearTimeout(timer);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("popstate", restore);
      window.history.scrollRestoration = before;
    };
  }, []);
}

/**
 * 押した物が一覧から消えたとき、キーボードの位置を近くに残す。
 *
 * 表の行なら同じ位置に来た行の操作へ、そのほかは直前の並びへ、無ければ見出しへ移す。
 * 何もしないと焦点がページの先頭に落ち、続けて消すたびに左の項目からたどり直しになる。
 */
export function useFocusMemory(): void {
  useEffect(() => {
    let last: { element: Element; rows: Element | null; index: number; previous: Element | null } | null = null;
    let frame = 0;
    const onFocus = (event: FocusEvent) => {
      const element = event.target as Element;
      if (element.closest(".adm-main")) {
        const row = element.closest("tr");
        last = { element, rows: row?.parentElement ?? null, index: row?.parentElement ? [...row.parentElement.children].indexOf(row) : 0, previous: element.previousElementSibling };
      } else if (element.closest(".adm-nav, .adm-select")) last = null;
    };
    const settle = () => {
      if (!last || last.element.isConnected || document.activeElement !== document.body || document.querySelector("[role=dialog]")) return;
      const rows = last.rows?.isConnected ? [...last.rows.children] : [];
      const row = rows[Math.min(last.index, rows.length - 1)];
      const target = row?.querySelector<HTMLElement>("button:not(:disabled), a[href]")
        ?? rows.map((item) => item.querySelector<HTMLElement>("button:not(:disabled), a[href]")).filter((item) => item !== null).pop()
        ?? (last.previous?.isConnected ? last.previous as HTMLElement : null)
        ?? document.querySelector<HTMLElement>(".adm-main h1");
      last = null;
      if (!target) return;
      if (target.tabIndex < 0) target.setAttribute("tabindex", "-1");
      target.focus({ preventScroll: target.tabIndex < 0 });
    };
    const observer = new MutationObserver(() => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(settle);
    });
    document.addEventListener("focusin", onFocus);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      document.removeEventListener("focusin", onFocus);
      observer.disconnect();
      window.cancelAnimationFrame(frame);
    };
  }, []);
}
