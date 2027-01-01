/** 一つのまとまりで一度に見せる候補の数。 */
export const CANDIDATES_SHOWN = 6;

/** `turn` 回入れ替えたあとに見せる候補。終わりまで来たら先頭へ回り、見せる数を変えない。 */
export function candidatesAt<T>(works: readonly T[], turn: number): T[] {
  if (works.length <= CANDIDATES_SHOWN) return [...works];
  return Array.from({ length: CANDIDATES_SHOWN }, (_, index) => works[(turn * CANDIDATES_SHOWN + index) % works.length]);
}

interface OrderEnds {
  previous?: { id: string } | null;
  next?: { id: string } | null;
}

/** 前後が同じ作品になる並びは、先の一つだけを残す。シリーズと同じ順のコレクションで起きる。 */
export function distinctOrders<T extends OrderEnds>(orders: readonly T[]): T[] {
  return orders.filter((order, index) => !orders.slice(0, index).some((other) => other.next?.id === order.next?.id && other.previous?.id === order.previous?.id));
}

/** 並びの続きを読むボタンの言葉。 */
export function continueLabel(started: boolean, finished: number): string {
  return started ? "続きを読む" : finished > 0 ? "次を読む" : "最初から読む";
}
