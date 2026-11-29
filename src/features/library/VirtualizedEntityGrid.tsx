import { EntityCard, type EntityWatchState } from "@/components/EntityCard";
import type { EntityFacet } from "@/types/library";
import { useVirtualRows, VirtualRows } from "@/features/library/virtualRows";

interface VirtualizedEntityGridProps {
  items: EntityFacet[];
  kind: "person" | "series";
  selectionMode?: boolean;
  /** Keys of the selected entities, as `source:sourceKey`. */
  selected?: Set<string>;
  onSelect?: (entity: EntityFacet, selected: boolean) => void;
  /** 追いかけているかどうか。一覧を開くとき1回読んだ結果を渡す。 */
  watchState?: (entity: EntityFacet) => EntityWatchState;
  onToggleWatch?: (entity: EntityFacet, next: boolean) => void;
  /** 監視を変えられない理由（棚）。 */
  watchHint?: string;
}

/** One entity's identity across a list. Facets have no row id of their own. */
export function entityKey(entity: { source: string; sourceKey: string }): string {
  return `${entity.source}:${entity.sourceKey}`;
}

const MIN_COLUMN_WIDTH = 320;
const GRID_GAP = 16;
const INITIAL_RENDER_LIMIT = 90;

export function entityGridColumnCount(width: number): number {
  return Math.max(1, Math.floor((Math.max(0, width) + GRID_GAP) / (MIN_COLUMN_WIDTH + GRID_GAP)));
}

/** Keep only entity rows close to AppFrame's scroll viewport in the DOM. */
export function VirtualizedEntityGrid({ items, kind, selectionMode = false, selected, onSelect, watchState, onToggleWatch, watchHint }: VirtualizedEntityGridProps) {
  const { listRef: gridRef, scrollElement, width, columns, scrollMargin, virtualizer } = useVirtualRows({
    widthKey: "entity",
    items,
    columnCount: entityGridColumnCount,
    estimateSize: 154,
    rowKey: (entity, index) => `${entity?.source ?? "row"}:${entity?.sourceKey ?? index}`,
    gap: GRID_GAP,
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
    />
  );

  // AppFrame supplies the production viewport. The bounded fallback prevents
  // an empty first paint and remains safe in isolated previews and tests.
  if (scrollElement && width <= 0) {
    return <div ref={gridRef} data-entity-virtualization-measuring />;
  }
  if (!scrollElement) {
    return (
      <div
        ref={gridRef}
        style={{ display: "grid", gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gap: GRID_GAP }}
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
        gap={GRID_GAP}
        renderItem={renderEntity}
      />
    </div>
  );
}
