import { useLayoutEffect, useRef, type RefObject } from "react";

/** 仮想一覧のうち、ここで使う分。二つのアプリの版が違っても同じ部品を使えるよう、形だけで受け取る。 */
interface RowList {
  measurementsCache: readonly { index: number; start: number; size: number }[];
}

/**
 * 一覧の上端の、スクロールする中での本当の位置と、仮想一覧が思っている位置との差。一覧より上の見出しや
 * 棚は後から高さが変わることがあり、その間は行の位置がまとめてずれる。
 */
function drift(scroller: HTMLElement, node: HTMLElement | null, rows: RowList["measurementsCache"]): number {
  if (!node || !rows.length) return 0;
  return node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - rows[0].start;
}

/** 一覧のどこを見ていたか。`item` は先頭に見えていた項目の番号、`into` はその行の上端からの距離、`width` は覚えたときの一覧の幅。 */
export interface ListPlace { item: number; into: number; width: number }

/** 置き直しをやめるまでの時間。行は描かれてから高さが決まるので、落ち着くまで合わせ続ける。 */
const SETTLE_MS = 1_200;
const STABLE_FRAMES = 4;

/** 画面の上端 `top` に見えている項目。一覧より上（見出しなど）を見ているときは無い。 */
export function listPlaceAt(rows: RowList["measurementsCache"], columns: number, width: number, top: number): ListPlace | null {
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
  return { item: row.index * columns, into: top - row.start, width };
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
/** 覚えた所の、いまの位置。一覧の幅が覚えたときと同じなら null を返し、呼び手の px をそのまま使わせる。 */
export const findListPlace = (scroller: HTMLElement, place: ListPlace): number | null => finders.get(scroller)?.top(place) ?? null;

/**
 * 画面を回したり窓の幅を変えたりしても、見ていた項目を上端に保つ。位置を px のまま残すと、一列が三列に
 * なった時点で、三倍先の項目を見ていることになる。列の数が同じでも、行の高さと上の見出しの高さは変わる。
 *
 * `width` は、まだ分からない間は 0 を渡す。
 */
export function useKeptRow(scroller: HTMLElement | null, listRef: RefObject<HTMLElement | null>, list: RowList, columns: number, width: number): void {
  const latest = useRef({ list, columns, width });
  latest.current = { list, columns, width };
  const kept = useRef<{ place: ListPlace | null; top: number }>({ place: null, top: 0 });
  const placing = useRef(false);
  const before = useRef({ width: 0, columns: 0 });

  // 登録と片付けは描画と同じ時に済ませる。遅らせると、画面を移った直後の復元が、外れた一覧の並びを読む。
  useLayoutEffect(() => {
    if (!scroller) return;
    const placeAt = (top: number) => {
      const { list: { measurementsCache: rows }, columns: across, width: wide } = latest.current;
      return wide > 0 ? listPlaceAt(rows, across, wide, top - drift(scroller, listRef.current, rows)) : null;
    };
    const read = () => {
      // 幅が変わってから並び直すまでの間の、ブラウザーが詰めた位置を読まない。比べるのは一覧自身の幅。
      // 広い窓では、枠だけが広がって一覧は上限の幅に留まる。
      const measured = listRef.current?.clientWidth ?? 0;
      if (measured > 0 && measured !== latest.current.width) return;
      const top = scroller.scrollTop;
      // 置き直した所のままなら、覚えた項目を変えない。行き来するたびに少しずつ前へずれる。
      if (placing.current || (kept.current.place && Math.abs(top - kept.current.top) < 2)) return;
      kept.current = { place: placeAt(top), top };
    };
    const finder: Finder = {
      at: placeAt,
      top: (place) => {
        const { list: { measurementsCache: rows }, columns: across, width: wide } = latest.current;
        const top = wide <= 0 || wide === place.width ? null : listPlaceTop(rows, across, place);
        return top === null ? null : top + drift(scroller, listRef.current, rows);
      },
    };
    read();
    finders.set(scroller, finder);
    scroller.addEventListener("scroll", read, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", read);
      if (finders.get(scroller) === finder) finders.delete(scroller);
    };
  }, [listRef, scroller]);

  useLayoutEffect(() => {
    const previous = before.current;
    if (width <= 0) return;
    before.current = { width, columns };
    const place = kept.current.place;
    if (!scroller || (previous.width === width && previous.columns === columns)) return;
    if (previous.width <= 0 || !place) {
      const top = scroller.scrollTop;
      kept.current = { place: listPlaceAt(latest.current.list.measurementsCache, columns, width, top - drift(scroller, listRef.current, latest.current.list.measurementsCache)), top };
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
      const rows = latest.current.list.measurementsCache;
      const inList = listPlaceTop(rows, columns, place);
      if (inList === null) { stop(); return; }
      const top = inList + drift(scroller, listRef.current, rows);
      const moved = Math.abs(scroller.scrollTop - top) > 1;
      if (moved) scroller.scrollTop = top;
      stable = moved ? 0 : stable + 1;
      if (stable >= STABLE_FRAMES || performance.now() - started > SETTLE_MS) { stop(); return; }
      frame = requestAnimationFrame(step);
    };
    for (const name of moves) window.addEventListener(name, stop, { capture: true, passive: true });
    step();
    return () => { if (placing.current) stop(); };
  }, [columns, listRef, scroller, width]);
}
