import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useKeptRow } from "@shared/ui/keptRow";
import { useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";

/**
 * 一覧の幅を、外れているあいだも覚えておく。
 *
 * タブを切り替えると仮想リストは丸ごと外れて付け直される。付け直した最初の
 * 描画では幅がまだ 0 なので、**高さ 0 の空div**を返していた。そこでスクロール
 * 容器の高さが一瞬つぶれ、ブラウザは scrollTop を 0 へ切り詰める。戻ってきた
 * ときに読み直す位置は、その切り詰められた 0 である。
 *
 * 幅は「この一覧の状態」ではなく「いまの画面の形」なので、部品が外れても
 * 失う理由がない。覚えておけば、付け直した一枚目から本物の行を出せる。
 * 窓の大きさが変わっていたら、直後の layout effect が測り直して直す。
 *
 * **試験では、これが跨いで残る。** 部品の外にある表なので、前の試験が置いた
 * 幅を次の試験が引き継ぐ。一覧の試験は `clientWidth` を毎回自分で決めて
 * いるので今は困らないが、決めずに描く試験を足すと、走らせる順で結果が
 * 変わる。足すときは幅も一緒に決めること。
 */
const lastKnownWidth = new Map<string, number>();

/**
 * 測った行の高さ。一覧ごとに、最後の幅の分だけ持つ。
 *
 * 遠くまで送って作品を開き、戻ると、上の行は測り直すまで見積もりの高さになる。行ごとの
 * ずれが積もって、覚えた位置に別の行が来ていた。
 */
const measuredRows = new Map<string, { width: number; sizes: Map<string | number | bigint, number> }>();

/**
 * 画面全体のスクロールに乗る、列のある仮想一覧の土台。作品と作者・シリーズの
 * 一覧が使う。列の数・行の見積もり・行の鍵は一覧ごとに渡す。
 *
 * `widthKey` は幅を覚えておく名前。列の決め方が違う一覧は別の名前にする。
 */
export function useVirtualRows<T>({ widthKey, items, columnCount, estimateSize, rowKey, gap, overscan }: {
  widthKey: string;
  items: readonly T[];
  columnCount: (width: number) => number;
  estimateSize: number;
  /** 行の先頭の項目（無ければ `undefined`）と行の番号から、行の鍵を作る。列の数は前に付ける。 */
  rowKey: (first: T | undefined, index: number) => string;
  gap: number;
  overscan: number;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  // ページを描く時点で AppFrame はある。最初からスクロール容器を探し、
  // 仮想一覧に切り替える直前に通常のカードを作って捨てるのを防ぐ。
  const [scrollElement, setScrollElement] = useState<HTMLElement | null>(() =>
    document.getElementById("main-content"),
  );
  const [width, setWidth] = useState(() => lastKnownWidth.get(widthKey) ?? 0);
  const [scrollMargin, setScrollMargin] = useState(0);
  const columns = columnCount(width);
  const rowCount = Math.ceil(items.length / columns);

  useLayoutEffect(() => {
    const node = listRef.current;
    if (!node) return;
    const scroller = node.closest<HTMLElement>(".app-main");
    setScrollElement(scroller);
    const updateGeometry = () => {
      const measured = node.clientWidth;
      // 0 は「幅が無い」ではなく「まだ測れていない」。タブを隠したときや
      // 付け直した直後に ResizeObserver が 0 を報せることがあり、それを
      // 採ると一覧が高さ 0 につぶれ、スクロール位置が切り詰められる。
      // 一度測った幅がある間は、0 で上書きしない。
      if (measured <= 0) return;
      lastKnownWidth.set(widthKey, measured);
      setWidth((current) => current === measured ? current : measured);
      if (scroller) {
        const nextMargin = node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
        setScrollMargin((current) => Math.abs(current - nextMargin) < 0.5 ? current : nextMargin);
      }
    };
    updateGeometry();
    const observer = new ResizeObserver(updateGeometry);
    observer.observe(node);
    // 一覧より上の棚や見出しの高さが後から変わったときも、行の位置を測り直す。
    for (let box = node.parentElement; box && scroller?.contains(box); box = box.parentElement) observer.observe(box);
    return () => observer.disconnect();
  }, [widthKey]);

  const keyOf = (index: number) => `${columns}:${rowKey(items[index * columns], index)}`;
  const remembered = measuredRows.get(widthKey);
  const known = remembered?.width === width ? remembered.sizes : null;
  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollElement,
    // 仮想一覧をつなぐと、ページのスクロール位置が初期位置に揃う。
    // タブの切り替え、絞り込み、履歴の移動で先頭に戻らないように、
    // スクロール容器の用意ができてから接続し、その時点の位置を初期値にする。
    enabled: Boolean(scrollElement),
    initialOffset: () => scrollElement?.scrollTop ?? 0,
    // 実測値を渡す。見積もりが小さいと、実寸を測るまで全体の高さを短く言い、
    // 遷移の途中でつまみが跳ねる。
    estimateSize: (index) => known?.get(keyOf(index)) ?? estimateSize,
    getItemKey: keyOf,
    gap,
    overscan,
    scrollMargin,
  });

  useKeptRow(scrollElement, listRef, virtualizer, columns, width);

  useEffect(() => () => {
    const sizes = new Map(measuredRows.get(widthKey)?.width === width ? measuredRows.get(widthKey)?.sizes : undefined);
    virtualizer.itemSizeCache.forEach((size, key) => sizes.set(key, size));
    measuredRows.set(widthKey, { width, sizes });
  }, [virtualizer, width, widthKey]);

  return { listRef, scrollElement, width, columns, scrollMargin, virtualizer };
}

/** 仮想一覧の行を並べる。見えている行だけを、測った位置に置く。 */
export function VirtualRows<T>({ virtualizer, scrollMargin, items, columns, gridTemplateColumns, gap, renderItem }: {
  virtualizer: Virtualizer<HTMLElement, Element>;
  scrollMargin: number;
  items: readonly T[];
  columns: number;
  gridTemplateColumns: string;
  gap: number;
  renderItem: (item: T) => ReactNode;
}) {
  return <>
    {virtualizer.getVirtualItems().map((virtualRow) => (
      <div
        key={virtualRow.key}
        ref={virtualizer.measureElement}
        data-index={virtualRow.index}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: "100%",
          display: "grid",
          gridTemplateColumns,
          gap,
          transform: `translateY(${virtualRow.start - scrollMargin}px)`,
        }}
      >
        {items.slice(virtualRow.index * columns, (virtualRow.index + 1) * columns).map(renderItem)}
      </div>
    ))}
  </>;
}
