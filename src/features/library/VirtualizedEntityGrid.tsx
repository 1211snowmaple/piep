import { useCallback } from "react";
import type { ViewMode } from "@/lib/viewMode";
import { EntityCard, type EntityWatchState } from "@/components/EntityCard";
import type { EntityFacet } from "@/types/library";
import { useVirtualRows, VirtualRows } from "@/features/library/virtualRows";

interface VirtualizedEntityGridProps {
  items: EntityFacet[];
  kind: "person" | "series";
  selectionMode?: boolean;
  /** 選んだ entity のキー。`source:sourceKey` の形。 */
  selected?: Set<string>;
  onSelect?: (entity: EntityFacet, selected: boolean) => void;
  /** 追いかけているかどうか。一覧を開くとき1回読んだ結果を渡す。 */
  watchState?: (entity: EntityFacet) => EntityWatchState;
  onToggleWatch?: (entity: EntityFacet, next: boolean) => void;
  /** 監視を変えられない理由（棚）。 */
  watchHint?: string;
  view?: ViewMode;
}

/** 一覧をまたぐ 1 つの entity の識別子。facet には行の id がない。 */
export function entityKey(entity: { source: string; sourceKey: string }): string {
  return `${entity.source}:${entity.sourceKey}`;
}

/** 作者のカードは右に表紙を三枚並べるので、シリーズや行より広く取る。 */
const MIN_COLUMN_WIDTH = { person: 410, series: 320 } as const;
const GRID_GAP = 14;
const ROW_GAP = 8;
const INITIAL_RENDER_LIMIT = 90;

export function entityGridColumnCount(width: number, minimum: number = MIN_COLUMN_WIDTH.series, gap: number = GRID_GAP): number {
  return Math.max(1, Math.floor((Math.max(0, width) + gap) / (minimum + gap)));
}

/** AppFrame のスクロール領域の近くにある entity の行だけを DOM に置く。 */
export function VirtualizedEntityGrid({ items, kind, selectionMode = false, selected, onSelect, watchState, onToggleWatch, watchHint, view = "gallery" }: VirtualizedEntityGridProps) {
  const compact = view === "compact";
  const gap = compact ? ROW_GAP : GRID_GAP;
  const minimum = compact ? MIN_COLUMN_WIDTH.series : MIN_COLUMN_WIDTH[kind];
  const columnCount = useCallback((width: number) => entityGridColumnCount(width, minimum, gap), [gap, minimum]);
  const { listRef: gridRef, scrollElement, width, columns, scrollMargin, virtualizer } = useVirtualRows({
    widthKey: `entity-${kind}-${view}`,
    items,
    columnCount,
    estimateSize: compact ? 62 : 126,
    rowKey: (entity, index) => `${entity?.source ?? "row"}:${entity?.sourceKey ?? index}`,
    gap,
    overscan: 4,
  });

  const renderEntity = (entity: EntityFacet) => (
    <EntityCard
      key={entityKey(entity)}
      entity={entity}
      kind={kind}
      selectionMode={selectionMode}
      selected={selected?.has(entityKey(entity)) ?? false}
      onSelect={onSelect}
      watch={watchState?.(entity) ?? null}
      onToggleWatch={onToggleWatch}
      watchHint={watchHint}
      view={view}
    />
  );

  // AppFrame のスクロール容器が無い見本や単体試験では、最初の一定件数を直接描く。
  if (scrollElement && width <= 0) {
    return <div ref={gridRef} data-entity-virtualization-measuring />;
  }
  if (!scrollElement) {
    return (
      <div
        ref={gridRef}
        style={{ display: "grid", gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gap }}
        data-entity-virtualization-pending
      >
        {items.slice(0, INITIAL_RENDER_LIMIT).map(renderEntity)}
      </div>
    );
  }

  return (
    <div ref={gridRef} style={{ position: "relative", height: virtualizer.getTotalSize(), width: "100%" }} data-virtualized-entity-grid>
      <VirtualRows
        virtualizer={virtualizer}
        scrollMargin={scrollMargin}
        items={items}
        columns={columns}
        gridTemplateColumns={`repeat(${columns}, minmax(0, 1fr))`}
        gap={gap}
        renderItem={renderEntity}
      />
    </div>
  );
}
