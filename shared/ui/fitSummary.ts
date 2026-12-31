const MAX_LINES = 2;

/**
 * 紹介を、カードの残りの高さに入る行数（0〜2 行）にする。
 *
 * カードは下限の高さでそろえる。題や作者名は略さずに置き、残った場所だけを紹介に使う。
 * 場所のぶんだけ切ると字の途中で切れるので、紹介を外して残りを測り、行の単位で決める。
 */
export function fitSummary(body: HTMLElement): void {
  const slot = body.querySelector<HTMLElement>("[data-summary]");
  // 並んでいない（隠れている・試験の環境）ときは測れない。
  if (!slot || body.clientHeight <= 0) return;
  slot.setAttribute("data-lines", "0");
  const rest = [...body.children].filter((child) => child !== slot).map((child) => child.getBoundingClientRect());
  const used = Math.max(...rest.map((box) => box.bottom)) - Math.min(...rest.map((box) => box.top));
  const frame = getComputedStyle(body);
  const own = getComputedStyle(slot);
  const free = body.clientHeight - px(frame.paddingTop) - px(frame.paddingBottom) - used - px(own.marginTop);
  const line = px(own.lineHeight);
  // 端数の丸めで一行を失わない。
  const lines = line > 0 ? Math.max(0, Math.min(MAX_LINES, Math.floor((free + 0.75) / line))) : MAX_LINES;
  slot.setAttribute("data-lines", String(lines));
}

function px(value: string): number {
  return Number.parseFloat(value) || 0;
}
