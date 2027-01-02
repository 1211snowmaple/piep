import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const RESTORE_MS = 4_000;

interface Entry { y?: number; [key: string]: unknown }

function remember(change: Entry): void {
  window.history.replaceState({ ...(window.history.state as Entry | null), ...change }, "");
}

/** 絞り込みなど、中身を決める状態。位置と同じ履歴の項目に覚え、戻ったときに同じ中身を出す。 */
export function useEntryState<T extends string | boolean>(name: string, initial: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    const kept = (window.history.state as Entry | null)?.[name];
    return typeof kept === typeof initial ? kept as T : initial;
  });
  const change = useCallback((next: T) => { remember({ [name]: next }); setValue(next); }, [name]);
  return [value, change];
}

/**
 * 「戻る」「進む」と再読込で、読んでいた位置に戻す。
 *
 * 位置は履歴の項目ごとに覚える。ブラウザの復元は中身を読み込む前に働き、長い記録では先頭に戻るため、
 * 中身が足りるまで待ってから戻す。利用者が動かしたら、そこでやめる。
 * 別のページへ戻るときは、そのページに入れ替わってから始める。前のページの高さで足りると見誤らない。
 */
export function useScrollMemory(page: string): void {
  const arrive = useRef<(() => void) | null>(null);
  const shown = useRef("");
  useLayoutEffect(() => {
    shown.current = window.location.hash;
    arrive.current?.();
  }, [page]);
  useEffect(() => {
    const before = window.history.scrollRestoration;
    window.history.scrollRestoration = "manual";
    let stop: (() => void) | null = null;
    let timer = 0;
    const save = () => {
      if (stop) return;
      remember({ y: Math.round(window.scrollY) });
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
      watch.observe(document.body);
      move();
    };
    const onPop = () => {
      if (window.location.hash === shown.current) { restore(); return; }
      shown.current = window.location.hash;
      stop?.();
      window.clearTimeout(timer);
      // 入れ替わるまでは、前のページの位置をこの項目に書かない。
      const fallback = window.setTimeout(() => arrive.current?.(), 500);
      stop = () => { window.clearTimeout(fallback); stop = null; arrive.current = null; };
      arrive.current = restore;
    };
    const onScroll = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(save, 120);
    };
    restore();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("popstate", onPop);
    return () => {
      stop?.();
      window.clearTimeout(timer);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("popstate", onPop);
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
