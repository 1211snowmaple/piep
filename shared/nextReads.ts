/** 一つのまとまりで一度に見せる候補の数。 */
export const CANDIDATES_SHOWN = 6;

/** `turn` 回入れ替えたあとに見せる候補。終わりまで来たら先頭へ回り、見せる数を変えない。 */
export function candidatesAt<T>(works: readonly T[], turn: number): T[] {
  if (works.length <= CANDIDATES_SHOWN) return [...works];
  return Array.from({ length: CANDIDATES_SHOWN }, (_, index) => works[(turn * CANDIDATES_SHOWN + index) % works.length]);
}
