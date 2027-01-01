import { useEffect, useLayoutEffect, useRef } from "react";

/** 仮想一覧のうち、ここで使う分。二つのアプリの版が違っても同じ部品を使えるよう、形だけで受け取る。 */
interface RowList {
  measurementsCache: readonly { index: number; start: number; size: number }[];
}

/** 一覧のどこを見ていたか。`item` は先頭に見えていた項目の番号、`into` はその行の上端からの距離。 */
export interface ListPlace { item: number; into: number; columns: number }

/** 置き直しをやめるまでの時間。行は描かれてから高さが決まるので、落ち着くまで合わせ続ける。 */
const SETTLE_MS = 1_200;
const STABLE_FRAMES = 4;

/** 画面の上端 `top` に見えている項目。一覧より上（見出しなど）を見ているときは無い。 */
export function listPlaceAt(rows: RowList["measurementsCache"], columns: number, top: number): ListPlace | null {
  if (!rows.length || columns < 1 || top < rows[0].start) return null;
  let low = 0;
  let high = rows.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (rows[middle].start <= top) low = middle;
    else high = middle - 1;
  }
  // 大半が隠れた行でなく、次の行を見ていると数える。
  const row = top - rows[low].start > rows[low].size / 2 && rows[low + 1] ? rows[low + 1] : rows[low];
  return { item: row.index * columns, into: top - row.start, columns };
}

/** 覚えた項目がある行の、いまの並びでの位置。 */
export function listPlaceTop(rows: RowList["measurementsCache"], columns: number, place: ListPlace): number | null {
  const row = rows[Math.floor(place.item / columns)];
  return row ? row.start + place.into : null;
}

type Finder = { at: (top: number) => ListPlace | null; top: (place: ListPlace) => number | null };
const finders = new WeakMap<HTMLElement, Finder>();

/** この枠の中の一覧で見ている所。一覧が無ければ null。 */
export const readListPlace = (scroller: HTMLElement): ListPlace | null => finders.get(scroller)?.at(scroller.scrollTop) ?? null;
/** 覚えた所の、いまの位置。列の数が覚えたときと同じなら null を返し、呼び手の px をそのまま使わせる。 */
export const findListPlace = (scroller: HTMLElement, place: ListPlace): number | null => finders.get(scroller)?.top(place) ?? null;

/**
 * 画面を回したり窓の幅を変えたりして列の数が変わっても、見ていた項目を上端に保つ。
 * 位置を px のまま残すと、一列が三列になった時点で、三倍先の項目を見ていることになる。
 *
 * `columns` は、幅がまだ分からない間は 0 を渡す。
 */
export function useKeptRow(scroller: HTMLElement | null, list: RowList, columns: number): void {
  const latest = useRef({ list, columns });
  latest.current = { list, columns };
  const kept = useRef<{ place: ListPlace | null; top: number }>({ place: null, top: 0 });
  const placing = useRef(false);
  const before = useRef(0);

  useEffect(() => {
    if (!scroller) return;
    const read = () => {
      const top = scroller.scrollTop;
      // 置き直した所のままなら、覚えた項目を変えない。行き来するたびに少しずつ前へずれる。
      if (placing.current || (kept.current.place && Math.abs(top - kept.current.top) < 2)) return;
      kept.current = { place: listPlaceAt(latest.current.list.measurementsCache, latest.current.columns, top), top };
    };
    const finder: Finder = {
      at: (top) => listPlaceAt(latest.current.list.measurementsCache, latest.current.columns, top),
      top: (place) => latest.current.columns < 1 || latest.current.columns === place.columns ? null
        : listPlaceTop(latest.current.list.measurementsCache, latest.current.columns, place),
    };
    read();
    finders.set(scroller, finder);
    scroller.addEventListener("scroll", read, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", read);
      if (finders.get(scroller) === finder) finders.delete(scroller);
    };
  }, [scroller]);

  useLayoutEffect(() => {
    const previous = before.current;
    if (columns < 1) return;
    before.current = columns;
    const place = kept.current.place;
    if (!scroller || previous === columns) return;
    if (previous < 1 || !place) {
      const top = scroller.scrollTop;
      kept.current = { place: listPlaceAt(latest.current.list.measurementsCache, columns, top), top };
      return;
    }
    placing.current = true;
    const started = performance.now();
    let frame = 0;
    let stable = 0;
    const moves = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    const stop = () => {
      cancelAnimationFrame(frame);
      placing.current = false;
      kept.current = { place, top: scroller.scrollTop };
      for (const name of moves) window.removeEventListener(name, stop, true);
    };
    const step = () => {
      const top = listPlaceTop(latest.current.list.measurementsCache, columns, place);
      if (top === null) { stop(); return; }
      const moved = Math.abs(scroller.scrollTop - top) > 1;
      if (moved) scroller.scrollTop = top;
      stable = moved ? 0 : stable + 1;
      if (stable >= STABLE_FRAMES || performance.now() - started > SETTLE_MS) { stop(); return; }
      frame = requestAnimationFrame(step);
    };
    for (const name of moves) window.addEventListener(name, stop, { capture: true, passive: true });
    step();
    return () => { if (placing.current) stop(); };
  }, [columns, scroller]);
}
