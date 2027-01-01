import { useEffect, useState } from "react";

/**
 * 出すときに作り、閉じると消す窓の隣に置く。消えたら、開く前に焦点のあった所へ戻す。
 *
 * 窓の部品は、閉じた状態から開いたときにしか戻り先を覚えない。はじめから開いて作る窓では、
 * 閉じるとキーボードの位置が頁の先頭へ飛ぶ。
 */
export function ReturnFocus() {
  const [origin] = useState(() => document.activeElement);
  useEffect(() => () => {
    // 窓の中身が画面から外れてから見る。別の所へ焦点を移した処理があれば、それに従う。
    window.setTimeout(() => {
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (lost && origin instanceof HTMLElement && origin.isConnected) origin.focus({ preventScroll: true });
    });
  }, [origin]);
  return null;
}
