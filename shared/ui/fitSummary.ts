const MAX_LINES = 2;

/**
 * 紹介を、カードの残りの高さに入る行数（0〜2 行）にする。
 *
 * カードは下限の高さでそろえる。題や作者名は略さずに置き、残った場所だけを紹介に使う。
 * 場所のぶんだけ切ると字の途中で切れるので、紹介を外して残りを測り、行の単位で決める。
 */
export function fitSummary(body: HTMLElement): void {
  fitSummaries([body]);
}

/**
 * 並んだカードをまとめて測る。紹介を全部外してから測らないと、隣のカードの紹介で伸びた段の
 * 高さを「空き」と数えてしまい、段ごとにカードの高さが変わる。
 */
export function fitSummaries(bodies: HTMLElement[]): void {
  const cards = bodies.flatMap((body) => {
    const slot = body.querySelector<HTMLElement>("[data-summary]");
    // 並んでいない（隠れている・試験の環境）ときは測れない。
    return slot && body.clientHeight > 0 ? [{ body, slot }] : [];
  });
  for (const { slot } of cards) slot.setAttribute("data-lines", "0");
  const lines = cards.map(({ body, slot }) => linesFor(body, slot));
  cards.forEach(({ slot }, index) => slot.setAttribute("data-lines", String(lines[index])));
}

function linesFor(body: HTMLElement, slot: HTMLElement): number {
  const rest = [...body.children].filter((child) => child !== slot).map((child) => child.getBoundingClientRect());
  const used = Math.max(...rest.map((box) => box.bottom)) - Math.min(...rest.map((box) => box.top));
  const frame = getComputedStyle(body);
  const own = getComputedStyle(slot);
  const free = body.clientHeight - px(frame.paddingTop) - px(frame.paddingBottom) - used - px(own.marginTop);
  const line = px(own.lineHeight);
  // 端数の丸めで一行を失わない。
  return line > 0 ? Math.max(0, Math.min(MAX_LINES, Math.floor((free + 0.75) / line))) : MAX_LINES;
}

function px(value: string): number {
  return Number.parseFloat(value) || 0;
}
