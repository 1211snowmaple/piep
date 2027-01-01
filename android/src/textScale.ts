/**
 * 端末の設定で文字を大きくした倍率を測り、`--piep-text-scale` に置く。
 *
 * WebView は字の描き方だけを大きくし、`em` や計算済みの字の大きさには倍率を出さない。倍率の
 * 掛からない canvas と同じ字の幅を比べて求める。
 */
export function applyTextScale(): void {
  const text = "あいうえおかきくけこ";
  const font = "100px sans-serif";
  const context = document.createElement("canvas").getContext?.("2d");
  if (!context) return;
  context.font = font;
  const plain = context.measureText(text).width;
  const probe = document.createElement("span");
  probe.textContent = text;
  probe.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;letter-spacing:0;font:${font}`;
  document.body.append(probe);
  const shown = probe.getBoundingClientRect().width;
  probe.remove();
  const scale = plain > 0 && shown > 0 ? Math.round(shown / plain * 100) / 100 : 1;
  document.documentElement.style.setProperty("--piep-text-scale", String(Math.max(1, scale)));
  // 横に並べきれない大きさ。並べ方を替える画面が見る。
  document.documentElement.toggleAttribute("data-piep-large-text", scale >= 1.25);
}
