import { WorkCard } from "@/components/WorkCard";
import { useVirtualRows, VirtualRows } from "@/features/library/virtualRows";
import type { ShelfEntry } from "@/types/library";

type WorkListView = "gallery" | "compact";

interface VirtualizedWorkListProps {
  items: ShelfEntry[];
  view: WorkListView;
  selectionMode?: boolean;
  /** 選んだ作品の ID。 */
  selected?: ReadonlySet<string>;
  onSelect?: (work: ShelfEntry, selected: boolean) => void;
  /** 未保存の改稿がある作品の ID（作品の画面と同じ文字列）。 */
  revisedIds?: ReadonlySet<string>;
}

// Entity pages keep a shared author/series detail rail. At the default desktop
// width their work column is about 680px, so 360px cards could never form the
// two-column gallery the switch promises. 328px still leaves the 104px cover
// and five footer actions intact, while making two columns fit at 672px.
const GALLERY_MIN_WIDTH = 328;
const GALLERY_GAP = 16;
const LIST_GAP = 10;
const INITIAL_RENDER_LIMIT = 120;

export function libraryColumnCount(width: number, view: WorkListView): number {
  if (view === "compact") return 1;
  return Math.max(1, Math.floor((Math.max(0, width) + GALLERY_GAP) / (GALLERY_MIN_WIDTH + GALLERY_GAP)));
}

/**
 * Only rows close to the AppFrame scroll viewport are mounted. The query can
 * retain every fetched item for selection and cursor continuity without
 * growing the WebView DOM to tens of thousands of cards.
 */
export function VirtualizedWorkList({
  items,
  view,
  selectionMode = false,
  selected,
  onSelect,
  revisedIds,
}: VirtualizedWorkListProps) {
  const { listRef, scrollElement, width, columns, scrollMargin, virtualizer } = useVirtualRows({
    widthKey: view,
    items,
    columnCount: (measured) => libraryColumnCount(measured, view),
    // 実測値。行の下限を変えたらここも合わせる。
    estimateSize: view === "compact" ? 173 : 238,
    rowKey: (first, index) => String(first?.id ?? index),
    gap: view === "compact" ? LIST_GAP : GALLERY_GAP,
    overscan: view === "compact" ? 8 : 3,
  });

  const renderWork = (work: ShelfEntry) => (
    <WorkCard
      key={work.id}
      compact={view === "compact"}
      work={work}
      revised={revisedIds?.has(work.id)}
      selectionMode={selectionMode}
      selected={selected?.has(work.id)}
      onSelect={onSelect}
    />
  );

  // AppFrame supplies the scroll container in production. Keeping a bounded
  // regular layout until it is discovered avoids an empty first paint and
  // supports isolated component/test rendering without a synthetic viewport.
  if (scrollElement && width <= 0) {
    return <div ref={listRef} data-virtualization-measuring />;
  }
  if (!scrollElement) {
    return <div ref={listRef} className={view === "gallery" ? "library-grid" : undefined} style={view === "compact" ? { display: "grid", gap: LIST_GAP } : undefined} data-virtualization-pending>{items.slice(0, INITIAL_RENDER_LIMIT).map(renderWork)}</div>;
  }

  return (
    <div ref={listRef} style={{ position: "relative", height: virtualizer.getTotalSize(), width: "100%" }} data-virtualized-work-list>
      <VirtualRows
        virtualizer={virtualizer}
        scrollMargin={scrollMargin}
        items={items}
        columns={columns}
        gridTemplateColumns={view === "gallery" ? `repeat(${columns}, minmax(0, 1fr))` : "minmax(0, 1fr)"}
        gap={GALLERY_GAP}
        renderItem={renderWork}
      />
    </div>
  );
}
