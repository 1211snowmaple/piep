import { useQuery } from "@tanstack/react-query";
import { getPcWorkNeighbors, sameReadingScope, type PcReadingOrder, type PcWork } from "./pcApi";
import { connectedShelf, connectedShelfKey } from "./shelf";

export type NeighborWork = { work: PcWork; label: string; place: string };

/** 並びごとの前後の作品を並べる。シリーズとコレクションで同じ作品になったら一度だけ出す。 */
export function neighborWorks(orders: readonly PcReadingOrder[], side: "next" | "previous"): NeighborWork[] {
  const found = new Map<string, NeighborWork>();
  for (const order of orders) {
    const work = order[side];
    if (!work || found.has(work.id)) continue;
    const position = order.position + (side === "next" ? 1 : -1);
    found.set(work.id, { work, label: side === "next" ? "次の話" : "前の話", place: `${order.title} ${position} / ${order.total}` });
  }
  return [...found.values()];
}

/** 開いている作品の前後。つながっている棚の作品だけ引く。引けなければ何も出さない。 */
export function useReadingOrder(work: PcWork, enabled: boolean): readonly PcReadingOrder[] {
  const shelf = connectedShelf();
  const here = Boolean(shelf && sameReadingScope(work.readingScope, shelf));
  const query = useQuery({ queryKey: ["work-neighbors", work.id, connectedShelfKey()], queryFn: () => getPcWorkNeighbors(work.id), enabled: enabled && here });
  return here && enabled ? query.data ?? [] : [];
}
