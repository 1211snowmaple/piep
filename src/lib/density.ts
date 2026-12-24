const STORAGE_KEY = "piep.dense";

/**
 * 表示の詰め具合は、スタイルシートが反応する root の属性。以前の設定の切り替えは
 * 誰も読まない flag を書くだけで、切り替えても見た目は何も変わらなかった。
 */
export function applyDensity(dense: boolean) {
  document.documentElement.dataset.density = dense ? "compact" : "comfortable";
  try {
    localStorage.setItem(STORAGE_KEY, String(dense));
  } catch {
    /* 設定の保存はできる範囲でよい。いまのセッションには選択が反映されている。 */
  }
}

export function isDense(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

/** 起動時に 1 回適用し、再起動しても選択が残るようにする。 */
export function applyStoredDensity() {
  applyDensity(isDense());
}
