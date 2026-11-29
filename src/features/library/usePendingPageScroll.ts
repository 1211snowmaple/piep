import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useAppRouter } from "@/app/router";
import { listenForScrollIntent } from "@/lib/scroll";

type Pending = { navigationId: number; location: string };

/** ページ移動のあとの一度きりのスクロールの予約。`usePendingPageScroll` が返す。 */
export interface PendingPageScroll {
  /** 次の移動先（URL の検索部分）に予約する。前の予約は取り消す。 */
  arm: (target: URLSearchParams) => void;
  /** @internal `useSpendPendingPageScroll` が読む。 */
  state: { pending: { current: Pending | null }; cancel: () => void; navigationId: number; currentLocation: string };
}

/**
 * 一覧のページを移ったあとのスクロールを、その移動だけのものとして予約する。
 *
 * 予約は頼んだ移動ちょうど一つに属する。持ち主を決めないと、遅い読み込みが
 * 戻る・進むのあとに終わり、履歴の別の項目のためにルーターが戻した位置を
 * 上書きする。読み手が自分でスクロールしたら予約は捨てる。
 *
 * 使うのは `useSpendPendingPageScroll` と組で。予約はここ、使うのは新しい行が
 * 並んだあと。
 */
export function usePendingPageScroll(): PendingPageScroll {
  const { pathname, search, navigationId } = useAppRouter();
  const pending = useRef<Pending | null>(null);
  const stopScrollIntent = useRef<() => void>(() => undefined);
  const cancel = useCallback(() => {
    pending.current = null;
    stopScrollIntent.current();
    stopScrollIntent.current = () => undefined;
  }, []);
  const arm = useCallback((target: URLSearchParams) => {
    cancel();
    pending.current = {
      navigationId: navigationId + 1,
      location: `${pathname}${target.size ? `?${target.toString()}` : ""}`,
    };
    const viewport = document.getElementById("main-content");
    stopScrollIntent.current = viewport
      ? listenForScrollIntent(viewport, cancel)
      : () => undefined;
  }, [cancel, navigationId, pathname]);
  const currentLocation = `${pathname}${search}`;
  useEffect(() => {
    const value = pending.current;
    if (!value || navigationId < value.navigationId) return;
    if (navigationId !== value.navigationId || currentLocation !== value.location) {
      cancel();
    }
  }, [cancel, currentLocation, navigationId]);
  useEffect(() => cancel, [cancel]);
  return { arm, state: { pending, cancel, navigationId, currentLocation } };
}

/**
 * 予約したスクロールを、頼んだページの行が届いたときに一度だけ行う。
 *
 * 押したときにスクロールすると、離れるページの上へ移り、次のページを読む
 * あいだそこに留まり、足もとの行が入れ替わる。一度で済むはずの動きが二度になり、
 * ブラウザのスクロールの固定とも競って位置が戻されることがあった。
 * 新しい行が描かれる同じ描画で動かすため、layout effect で行う。
 *
 * `listIdentity` は一覧の中身を表す文字列。読み込み済みのページは頼んだ描画で
 * すでに揃うので、`settled` が変わらないまま終わる。それでも走るように、一覧の
 * 中身が変わったことでも見直す。`scroll` は変わらない関数を渡す。
 */
export function useSpendPendingPageScroll(
  { state }: PendingPageScroll,
  settled: boolean,
  listIdentity: string,
  scroll: () => void,
) {
  const { pending, cancel, navigationId, currentLocation } = state;
  useLayoutEffect(() => {
    const value = pending.current;
    if (!value || !settled) return;
    if (value.navigationId !== navigationId || value.location !== currentLocation) {
      cancel();
      return;
    }
    cancel();
    scroll();
  }, [cancel, currentLocation, listIdentity, navigationId, pending, scroll, settled]);
}
