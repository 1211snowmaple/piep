/** 今出ている画面の崩れを数える。`page.evaluate` や WebView へ関数ごと送って使う。 */
export function layoutAudit(): { width: number; height: number; found: string[] };
