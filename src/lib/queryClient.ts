import { QueryClient } from "@tanstack/react-query";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

// 入力しながらの検索は短命なキーを多く作る。全体の 5 分の枠まで残すと、候補の
// 中身がすべて無駄に生き続ける。
queryClient.setQueryDefaults(["search-suggest"], {
  staleTime: 5 * 60_000,
  gcTime: 60_000,
  retry: false,
});
queryClient.setQueryDefaults(["filter-facet-search"], {
  staleTime: 5 * 60_000,
  gcTime: 60_000,
  retry: false,
});

// 検索と絞り込みの組ごとに無限ページのキャッシュを持つ。GC の時間を短くし、条件を
// 変えた後に、大きなライブラリを最後までスクロールした検索がいくつも残らないようにする。
queryClient.setQueryDefaults(["library"], {
  staleTime: 30_000,
  gcTime: 2 * 60_000,
});

// facet が変わるのはライブラリを変更した後だけで、そのときは呼び出し側が明示的に無効化する。
// 普通のタブ移動で集計の問い合わせを繰り返さない。
queryClient.setQueryDefaults(["library-facets"], {
  staleTime: 5 * 60_000,
  gcTime: 10 * 60_000,
});
queryClient.setQueryDefaults(["library-entities"], {
  staleTime: 60_000,
  gcTime: 2 * 60_000,
});
