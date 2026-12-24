/**
 * 無限一覧は意図して上限を持つ。通常の 25 ページで、十分長いスクロール履歴 (既定の
 * ページの大きさで 500 枚) を保ちつつ、長く開いた 1 つの画面が大きなライブラリを
 * 丸ごと抱えないようにする。追い出された行には番号ページで届く。
 */
export const INFINITE_LIST_MAX_PAGES = 25;

export const boundedInfiniteListOptions = {
  maxPages: INFINITE_LIST_MAX_PAGES,
  // 画面は前にしか進まない。これを明示することで、追い出した先頭のページは、cursor の
  // キャッシュを両方向に伸ばさず、番号ページか新しい検索で開き直すことも示す。
  getPreviousPageParam: () => undefined,
} as const;
