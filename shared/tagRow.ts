/** 行に収まる先頭からの件数。タグがある行には最低一件を出す。 */
export function visibleTagCount({
  widths, available, gap, overflowWidth, limit = widths.length,
}: {
  widths: readonly number[];
  available: number;
  gap: number;
  overflowWidth?: (hiddenCount: number) => number;
  limit?: number;
}): number {
  if (widths.length === 0) return 0;
  let used = 0;
  let fits = 0;
  const count = Math.min(limit, widths.length);
  for (let index = 0; index < count; index += 1) {
    const next = used + (index === 0 ? 0 : gap) + widths[index];
    const hidden = widths.length - index - 1;
    const reserve = hidden > 0 && overflowWidth ? gap + overflowWidth(hidden) : 0;
    if (next + reserve > available) break;
    used = next;
    fits += 1;
  }
  return Math.max(1, fits);
}

/**
 * 描かれたタグの行を実際の幅で測り、収まる件数だけを見せる。見せた件数を返す。
 * 行がまだ並んでいないとき（幅が 0）は何もせず `null` を返す。
 *
 * 画面は札に `data-tag`、残りの札に `data-tag-overflow` を付ける。残りの数は
 * `data-tag-overflow-count` の要素（無ければ残りの札そのもの）の文字に書く。そこは
 * 文字だけを子に持たせる。React が持つ文字の節をそのまま書き換えるので、描き直しと食い違わない。
 * 隠す札には `data-hidden` を付ける。残りがある間は行に `data-overflow` を付け、画面は
 * そのときだけ先頭の札を省略してよい。
 */
export function fitTagRow(row: HTMLElement, gap: number): number | null {
  const available = row.clientWidth;
  if (available <= 0) return null;
  const items = [...row.querySelectorAll<HTMLElement>("[data-tag]")];
  if (!items.length) return null;
  const overflow = row.querySelector<HTMLElement>("[data-tag-overflow]");
  const countHost = overflow?.querySelector<HTMLElement>("[data-tag-overflow-count]") ?? overflow;
  const writeCount = (hidden: number) => {
    if (!countHost) return;
    const text = `+${hidden}`;
    const node = countHost.firstChild;
    if (node instanceof Text && countHost.childNodes.length === 1) node.nodeValue = text;
    else countHost.textContent = text;
  };
  const widths = () => items.map((item) => item.offsetWidth);

  // 全部を並べてから測る。
  row.removeAttribute("data-overflow");
  items.forEach((item) => item.removeAttribute("data-hidden"));
  overflow?.removeAttribute("data-hidden");
  if (visibleTagCount({ widths: widths(), available, gap }) === items.length) {
    overflow?.setAttribute("data-hidden", "");
    return items.length;
  }

  // 長い先頭タグは省略時の幅で測る。自然幅だけで判定すると表示可能なタグまで隠れる。
  row.setAttribute("data-overflow", "");
  let visible = visibleTagCount({
    widths: widths(),
    available,
    gap,
    limit: items.length - 1,
    // +9 と +10 では実際の幅が違うため、候補ごとの残件数を書いて測る。
    overflowWidth: overflow ? (hidden) => {
      writeCount(hidden);
      return overflow.offsetWidth;
    } : undefined,
  });
  const show = () => {
    items.forEach((item, index) => item.toggleAttribute("data-hidden", index >= visible));
    writeCount(items.length - visible);
    overflow?.toggleAttribute("data-hidden", visible >= items.length);
    row.toggleAttribute("data-overflow", visible < items.length);
  };
  show();
  // 計算は書体の差し替えなどでずれる。並んだ行で確かめ、はみ出さなくなるまで減らす。
  while (visible > 1 && row.scrollWidth > row.clientWidth + 1) {
    visible -= 1;
    show();
  }
  return visible;
}

/** 行の幅か字の大きさが変わったときと、書体が届いたときに測り直す。止める関数を返す。 */
export function observeTagRow(row: HTMLElement, measure: () => void): () => void {
  const observer = new ResizeObserver(measure);
  observer.observe(row);
  // 端末の文字を大きくしても行の幅は変わらない。先頭の札の大きさで気づく。
  const first = row.querySelector("[data-tag]");
  if (first) observer.observe(first);
  // 書体が届くころには行が捨てられていることもある。
  let alive = true;
  document.fonts?.ready.then(() => { if (alive) measure(); }).catch(() => undefined);
  return () => { alive = false; observer.disconnect(); };
}
