import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
  // AppFrame is already mounted before a route child renders. Discovering its
  // viewport here avoids first constructing the fallback's real cards only to
  // tear them down in the following layout effect when virtualization activates.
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
    if (scroller) observer.observe(scroller);
    return () => observer.disconnect();
  }, [widthKey]);

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollElement,
    // The viewport is the whole page, not a box of our own, and attaching to it
    // scrolls it to whatever offset we claim to be at. Left at its default that
    // claim is zero, so opening a list - a tab, a filter, the back button -
    // threw the page to the top under the reader. Where they already are is the
    // only honest answer. Staying disabled until the viewport exists is what
    // makes that answer available: the offset is settled on first use and kept,
    // and the first use would otherwise come a render too early, when there is
    // nothing to read a position from and zero is all it could conclude.
    enabled: Boolean(scrollElement),
    initialOffset: () => scrollElement?.scrollTop ?? 0,
    // 実測値を渡す。見積もりが小さいと、実寸を測るまで全体の高さを短く言い、
    // 遷移の途中でつまみが跳ねる。
    estimateSize: () => estimateSize,
    getItemKey: (index) => `${columns}:${rowKey(items[index * columns], index)}`,
    gap,
    overscan,
    scrollMargin,
  });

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
