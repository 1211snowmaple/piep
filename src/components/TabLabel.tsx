import { formatNumber } from "@/lib/format";

/** タブの名前と件数。あとから届く件数の場所はいつも取っておき、隣のタブを動かさない。初めから分かっているなら `known`。 */
export function TabLabel({ count, known, children }: { count: number | null; known?: boolean; children: string }) {
  return <span className="library-tab">{children}<span className="library-tab__count" data-known={known || undefined}>{count === null ? "" : formatNumber(count)}</span></span>;
}
