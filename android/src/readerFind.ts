import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { matchRanges, matchSnippets, type MatchSnippet } from "@shared/readerSearch";

/** 一致した一か所。`index` はそのページの中で何番目か。 */
export interface ReaderHit extends MatchSnippet {
  page: number;
  index: number;
}

export interface ReaderFind {
  value: string;
  setValue: (value: string) => void;
  /** 実際に探した語。打っている途中の語とは、少しの間ずれる。 */
  term: string;
  hits: ReaderHit[];
  state: "idle" | "searching" | "done" | "failed";
  retry: () => void;
}

export const stepHit = (hits: ReaderHit[], hit: ReaderHit, delta: 1 | -1): ReaderHit => hits[hits.indexOf(hit) + delta] ?? hit;

/**
 * 開いている本文の全体から語を探す。
 *
 * 本文は端末に届いているので、サーバーには聞かない。開いていない面のためには何も読まない。
 */
export function useReaderFind({ key, pageCount, active, load }: { key: string | null; pageCount: number; active: boolean; load: (page: number) => Promise<string> }): ReaderFind {
  const [value, setValue] = useState("");
  const [result, setResult] = useState<{ key: string | null; term: string; hits: ReaderHit[]; failed: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const pages = useRef<{ key: string | null; html: Map<number, string> }>({ key, html: new Map() });
  const readPage = useEffectEvent(load);
  const wanted = value.trim();
  const settled = result !== null && result.key === key && result.term === wanted && !result.failed;

  useEffect(() => {
    if (!active || !key || !pageCount || !wanted || settled) return;
    let alive = true;
    const timer = window.setTimeout(() => void (async () => {
      if (pages.current.key !== key) pages.current = { key, html: new Map() };
      const { html } = pages.current;
      const hits: ReaderHit[] = [];
      try {
        for (let page = 0; page < pageCount; page += 1) {
          if (!html.has(page)) html.set(page, await readPage(page));
          if (!alive) return;
          matchSnippets(html.get(page)!, wanted).forEach((snippet, index) => hits.push({ ...snippet, page, index }));
          // 長い作品でも、探している間に字を打てるようにする。
          await new Promise((resolve) => setTimeout(resolve));
          if (!alive) return;
        }
        setResult({ key, term: wanted, hits, failed: false });
      } catch {
        if (alive) setResult({ key, term: wanted, hits: [], failed: true });
      }
    })(), 250);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [active, key, pageCount, wanted, settled, attempt]);

  const shown = result?.key === key ? result : null;
  const state = !wanted ? "idle" : shown?.term !== wanted ? "searching" : shown.failed ? "failed" : "done";
  return { value, setValue, term: shown?.term ?? "", hits: shown?.hits ?? [], state, retry: () => { setResult(null); setAttempt((count) => count + 1); } };
}

/**
 * 一致した所に色を付ける。
 *
 * 本文に要素を足すと、埋めた画像や選択中の字が作り直される。字の範囲だけを示す仕組みを使い、
 * 使えない端末では色を付けずに、その場所へ送るだけにする。
 * `shownPage` は今出ているページ。ページを移ると枠ごと作り直すので、新しい枠を見張り直す。
 */
export function useHitMarks(viewport: RefObject<HTMLElement | null>, hit: ReaderHit | null, term: string, shownPage: number | null): void {
  useEffect(() => {
    const registry = typeof CSS === "undefined" ? undefined : CSS.highlights;
    const root = viewport.current;
    if (!hit || !term || !registry || !root) return;
    let frame = 0;
    const paint = () => {
      frame = 0;
      const all: Range[] = [];
      const current: Range[] = [];
      for (const body of root.querySelectorAll<HTMLElement>(".online-document")) {
        const page = Number(body.closest<HTMLElement>("section[data-page]")?.dataset.page ?? hit.page);
        matchRanges(body, term).forEach((range, index) => (page === hit.page && index === hit.index ? current : all).push(range));
      }
      registry.set("reader-hit", new Highlight(...all));
      registry.set("reader-hit-current", new Highlight(...current));
    };
    const schedule = () => { frame ||= requestAnimationFrame(paint); };
    // ページをめくったり、続きが読み込まれたりしたら付け直す。
    const observer = new MutationObserver(schedule);
    observer.observe(root, { childList: true, subtree: true });
    schedule();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      registry.delete("reader-hit");
      registry.delete("reader-hit-current");
    };
  }, [viewport, hit, term, shownPage]);
}
