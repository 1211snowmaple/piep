import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

/**
 * 一覧の複数選択。作品・作者・シリーズ・コレクションの中の作品が、どれも同じ物を使う。
 *
 * 選んだ物は鍵ではなく中身ごと憶える。ページを移って一覧から外れても、選んだまま操作できる。
 * `range`（Shift を押しながら選ぶ）は、直前に選んだ所から今の所までを同じ状態にそろえる。
 * `keyOf` は描画をまたいで同じ関数を渡す。
 */
export function useSelection<T>(items: readonly T[], keyOf: (item: T) => string) {
  const [active, setActive] = useState(false);
  const [chosen, setChosen] = useState<T[]>([]);
  const keys = useMemo(() => new Set(chosen.map(keyOf)), [chosen, keyOf]);
  const allVisible = items.length > 0 && items.every((item) => keys.has(keyOf(item)));
  const anchor = useRef<string | null>(null);
  // `toggle` を一覧が伸びるたびに作り直すと、memo 化したカードが全部描き直しになる。
  const shown = useRef(items);
  useLayoutEffect(() => { shown.current = items; });

  const toggle = useCallback((item: T, next: boolean, range = false) => {
    const list = shown.current;
    const to = list.findIndex((entry) => keyOf(entry) === keyOf(item));
    const from = range && anchor.current !== null ? list.findIndex((entry) => keyOf(entry) === anchor.current) : -1;
    const targets = from < 0 || to < 0 ? [item] : list.slice(Math.min(from, to), Math.max(from, to) + 1);
    anchor.current = keyOf(item);
    setChosen((current) => next ? merge(current, targets, keyOf) : without(current, targets, keyOf));
  }, [keyOf]);
  const clear = useCallback(() => { anchor.current = null; setChosen([]); }, []);
  const leave = useCallback(() => { setActive(false); clear(); }, [clear]);
  const toggleVisible = () => setChosen((current) => allVisible ? without(current, items, keyOf) : merge(current, items, keyOf));
  return { active, setActive, chosen, keys, allVisible, toggle, toggleVisible, clear, leave };
}

function merge<T>(current: readonly T[], added: readonly T[], keyOf: (item: T) => string): T[] {
  const merged = new Map(current.map((item) => [keyOf(item), item]));
  for (const item of added) if (!merged.has(keyOf(item))) merged.set(keyOf(item), item);
  return [...merged.values()];
}

function without<T>(current: readonly T[], removed: readonly T[], keyOf: (item: T) => string): T[] {
  const gone = new Set(removed.map(keyOf));
  return current.filter((item) => !gone.has(keyOf(item)));
}
