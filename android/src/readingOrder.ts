import { useQuery } from "@tanstack/react-query";
import { getPcWorkNeighbors, sameReadingScope, type PcReadingOrder, type PcWork } from "./pcApi";
import { connectedShelf, connectedShelfKey } from "./shelf";

/** 開いている作品の前後。つながっている棚の作品だけ引く。引けなければ何も出さない。 */
export function useReadingOrder(work: PcWork, enabled: boolean): readonly PcReadingOrder[] {
  const shelf = connectedShelf();
  const here = Boolean(shelf && sameReadingScope(work.readingScope, shelf));
  const query = useQuery({ queryKey: ["work-neighbors", work.id, connectedShelfKey()], queryFn: () => getPcWorkNeighbors(work.id), enabled: enabled && here });
  return here && enabled ? query.data ?? [] : [];
}
