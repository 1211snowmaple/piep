/**
 * 読んでいた場所を、文字の大きさが変わっても指し続けるための目印。
 *
 * 位置をスクロール量(px)だけで憶えていたころは、文字サイズ・行間・本文幅を
 * 変えた瞬間に、しおりも読書中の位置もまとめてずれた。読書設定を自由に
 * 変えられることが売りなのに、**変えると場所を失う**という作りだった。
 *
 * 本文は行の終わりごとに要素（`<br>` など）を持っているので、それを数えて
 * 「何行目にいたか」で憶える。行は組み方を変えても同じ行のままなので、
 * 文字を大きくしても同じところへ戻れる。
 */

/**
 * 行の区切りとして数える要素。どれも本文の流れの中で 1 行を占める。
 *
 * pixiv の本文は `<br>` が行の終わりを作り、FANBOX や編集した本文は段落や
 * 見出しが並ぶ。両方を拾っておけば、どの取得元でも目印が足りなくならない。
 */
// 読めなかった画像は、代わりの文に替わっても同じ一つに数える。数が変わると、後ろの目印が全部ずれる。
const MARK_SELECTOR = "br, p, h2, h3, hr, img, .reader-missing-image, figure, blockquote, li";

function marks(article: HTMLElement): HTMLElement[] {
  return [...article.querySelectorAll<HTMLElement>(MARK_SELECTOR)];
}

/**
 * いま読んでいるところの手前にある、いちばん近い目印の番号。
 *
 * 「手前」は組み方で変わる。横書きなら窓の上端より上、縦書きなら窓の右端より
 * 右 ―― 縦書きでは行が上から下へ並び、桁が右から左へ進むので、上端で測ると
 * どの段落もほぼ同じ高さになり、**最初の目印で必ず打ち切られて null になる**。
 * 目印が無ければ px へ落ちるが、縦書きの px（scrollTop）は常に 0 なので、
 * 縦書きで読んだ場所は一つも憶えられていなかった。
 *
 * `covered` は、窓の上端に重なる帯の高さ。隠れている行は読んでいる所に数えない。
 */
export function currentAnchor(viewport: HTMLElement, article: HTMLElement, vertical = false, covered = 0): number | null {
  const found = marks(article);
  if (!found.length) return null;
  const box = viewport.getBoundingClientRect();
  let anchor: number | null = null;
  for (let index = 0; index < found.length; index += 1) {
    const rect = found[index].getBoundingClientRect();
    // まだ読んでいない側へ出たら、その手前が現在地。
    const beyond = vertical ? box.right - rect.right : rect.top - box.top - covered;
    if (beyond > 1) break;
    anchor = index;
  }
  return anchor;
}

/**
 * 論理方向で要素まで寄せる。
 *
 * 縦書きでは block が横、inline が縦になるので、`scrollTop` を直に書く
 * やり方ではどちらか一方でしか合わない。実装の無い環境（試験用の DOM など）
 * では黙って何もしない ―― 位置合わせのために読書が止まる道理はない。
 */
export function scrollElementIntoView(element: Element, options: ScrollIntoViewOptions): boolean {
  if (typeof element.scrollIntoView !== "function") return false;
  element.scrollIntoView(options);
  return true;
}

/**
 * 要素を窓の中央に置き、あとから届く挿絵で動いても置き直す。利用者が自分で動かしたらやめる。
 *
 * 滑らかに送ると、途中で挿絵が届いたときに打ち切られ、手前で止まる。
 */
export function holdInView(viewport: HTMLElement, article: HTMLElement, element: Element): () => void {
  return holdUntilMoved(viewport, article, () => { scrollElementIntoView(element, { block: "center", inline: "center", behavior: "auto" }); });
}

/**
 * 横書きで、控えた行を画面の上端に出し、あとから届く挿絵で動いても置き直す。利用者が自分で動かしたらやめる。
 * `placed` は置くたびに呼ぶ。目印が無くなっていれば何もせず null を返し、呼び手が px へ落とす。
 */
export function holdLine(viewport: HTMLElement, article: HTMLElement, line: LinePlace, placed: () => void): (() => void) | null {
  if (lineShift(viewport, article, line) === null) return null;
  return holdUntilMoved(viewport, article, () => {
    const shift = lineShift(viewport, article, line) ?? 0;
    if (Math.abs(shift) >= 1) viewport.scrollTop += shift;
    placed();
  });
}

function holdUntilMoved(viewport: HTMLElement, article: HTMLElement, place: () => void): () => void {
  place();
  if (typeof ResizeObserver === "undefined") return () => undefined;
  const observer = new ResizeObserver(place);
  observer.observe(article);
  const moves = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
  const stop = () => {
    observer.disconnect();
    for (const name of moves) viewport.ownerDocument.removeEventListener(name, stop, true);
  };
  for (const name of moves) viewport.ownerDocument.addEventListener(name, stop, { capture: true, passive: true });
  return stop;
}

/** その番号の目印。本文が変わって無くなっていれば null。 */
export const anchorMark = (article: HTMLElement, anchor: number): HTMLElement | null => marks(article)[anchor] ?? null;

/** 目印の番号まで送る。その番号が無ければ false を返し、呼び手が px へ落とす。 */
export function scrollToAnchor(_viewport: HTMLElement, article: HTMLElement, anchor: number): boolean {
  const mark = anchorMark(article, anchor);
  if (!mark) return false;
  return scrollElementIntoView(mark, { block: "start", inline: "start", behavior: "auto" });
}

/**
 * 縦書きで、あとから届いた画像の分だけ読んでいる所がずれるのを戻す。返り値で止める。
 *
 * 座標は左端から数えるので、まだ読んでいない側（左）の画像が伸びると、読んでいる行が右へ
 * 押し出される。読み終えた側の画像が伸びても行は動かないので、何もしない。
 */
export function steadyVerticalImages(viewport: HTMLElement, article: HTMLElement, onShift: () => void): () => void {
  const images = [...article.querySelectorAll("img")];
  if (!images.length || typeof ResizeObserver === "undefined") return () => undefined;
  const widths = new Map(images.map((image) => [image, image.getBoundingClientRect().width]));
  const observer = new ResizeObserver(() => {
    const edge = viewport.getBoundingClientRect().right;
    let pushed = 0;
    // 左（後ろ）の画像から見る。伸びる前の右端は、そこまでに伸びた分を引けば分かる。
    for (const image of [...images].reverse()) {
      const rect = image.getBoundingClientRect();
      const grown = rect.width - (widths.get(image) ?? 0);
      widths.set(image, rect.width);
      if (rect.right - pushed - grown <= edge + 1) pushed += grown;
      else break;
    }
    for (const image of images) widths.set(image, image.getBoundingClientRect().width);
    if (Math.abs(pushed) < 1) return;
    viewport.scrollLeft += pushed;
    onShift();
  });
  images.forEach((image) => observer.observe(image));
  return () => observer.disconnect();
}

/** 画面の上端にある本文の場所。目印の番号と、そこから先へ進んだ量で持つ。番号 -1 は最初の目印より前。 */
export interface LinePlace {
  index: number;
  /** 目印そのものの高さに対する割合。段落や絵の途中を指す。 */
  ratio: number;
  /** 目印を過ぎてからの px。番号 -1 では、本文の上の余白が見えている分だけ負になる。 */
  past: number;
  /** ほかの端末から来た場所。`SharedLine` の `part` で、あれば `ratio` と `past` は見ない。 */
  part?: number;
}

/**
 * 端末の間で受け渡す場所。`mark` は画面の上端より前にある目印の数、`part` は次の目印までの割合
 * （前半は目印そのもの、後半はその後の文）。同じ長さでも行の数は画面の幅と文字の大きさで変わるので、px では渡さない。
 */
export interface SharedLine {
  mark: number;
  part: number;
}

export const sharedPlace = ({ mark, part }: SharedLine): LinePlace => ({ index: mark - 1, ratio: 0, past: 0, part });

/** 読み進む向きで、画面の端から要素の始まりまで。`covered` は上端に重なる帯の高さ。 */
function leadOf(viewport: HTMLElement, element: HTMLElement, vertical: boolean, covered: number): number {
  const edge = viewport.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return vertical ? edge.right - box.right : box.top - edge.top - covered;
}

/**
 * `mark` 個めの目印の始まり・終わりと、次の目印（無ければ本文の終わり）の始まりまでの、画面の端からの隔たり。
 *
 * 絵と文の高さの比は画面の幅で変わる。一続きの長さとして割ると、絵のすぐ後の文で大きくずれるので、
 * `part` の前半を目印そのもの（絵や段落）、後半をその後の文に分ける。
 */
function leadsOf(viewport: HTMLElement, article: HTMLElement, found: HTMLElement[], mark: number, vertical: boolean, covered: number): [number, number, number] {
  const span = (element: HTMLElement) => {
    const box = element.getBoundingClientRect();
    return vertical ? box.width : box.height;
  };
  const start = leadOf(viewport, article, vertical, covered);
  const next = found[mark] ? leadOf(viewport, found[mark], vertical, covered) : start + span(article);
  if (mark === 0) return [start, start, Math.max(start, next)];
  const from = leadOf(viewport, found[mark - 1], vertical, covered);
  const end = Math.max(from, next);
  return [from, Math.min(end, from + span(found[mark - 1])), end];
}

/** `from` から `to` までのどこに画面の端があるか（0〜1）。長さが無ければ 0。 */
const shareOf = (from: number, to: number) => to > from ? Math.min(1, Math.max(0, -from / (to - from))) : 0;

/** 今いる場所を、ほかの端末へ渡す形で控える。本文より前（題や扉）を見ている間は null。 */
export function sharedLine(viewport: HTMLElement, article: HTMLElement, vertical = false, covered = 0): SharedLine | null {
  const found = marks(article);
  let low = 0;
  let high = found.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (leadOf(viewport, found[middle], vertical, covered) <= 1) low = middle + 1;
    else high = middle;
  }
  const [from, end, next] = leadsOf(viewport, article, found, low, vertical, covered);
  if (low === 0 && from > 1) return null;
  return { mark: low, part: end > 0 ? shareOf(from, end) / 2 : 0.5 + shareOf(end, next) / 2 };
}

/** 記録から読んだ値が、場所として使えるか。 */
export function isLinePlace(value: unknown): value is LinePlace {
  if (!value || typeof value !== "object") return false;
  const { index, ratio, past, part } = value as Partial<LinePlace>;
  if (part !== undefined && !(Number.isFinite(part) && part >= 0 && part <= 1)) return false;
  return Number.isSafeInteger(index) && index! >= -1 && Number.isFinite(ratio) && ratio! >= 0 && ratio! <= 1 && Number.isFinite(past);
}

function placeIn(viewport: HTMLElement, mark: HTMLElement, index: number): LinePlace {
  const box = mark.getBoundingClientRect();
  const passed = viewport.getBoundingClientRect().top - box.top;
  // 本文の頭では余白も控える。0 に丸めると、戻すときに余白の分だけ送られ、一行目が上の帯に隠れる。
  if (index < 0) return { index, ratio: 0, past: passed };
  const past = Math.max(0, passed);
  return { index, ratio: box.height > 0 ? Math.min(1, past / box.height) : 0, past: Math.max(0, past - box.height) };
}

/** 横書きの本文で、今いる場所を控える。送るたびに呼んでも重くならないよう、目印は二分して探す。 */
export function linePlace(viewport: HTMLElement, article: HTMLElement): LinePlace {
  const found = marks(article);
  const edge = viewport.getBoundingClientRect().top + 1;
  let low = 0;
  let high = found.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (found[middle].getBoundingClientRect().top <= edge) low = middle + 1;
    else high = middle;
  }
  return placeIn(viewport, found[low - 1] ?? article, low - 1);
}

/** 控えた場所の目印になった要素。無くなっていれば null。 */
export const lineMark = (article: HTMLElement, place: LinePlace): HTMLElement | null => place.index < 0 ? article : anchorMark(article, place.index);

/** 控えた場所を画面の上端へ出すのに送る量。目印が無くなっていれば null。縦書きは、ほかの端末から来た場所だけ。 */
export function lineShift(viewport: HTMLElement, article: HTMLElement, place: LinePlace, vertical = false, covered = 0): number | null {
  if (place.part !== undefined) {
    const found = marks(article);
    if (place.index >= found.length) return null;
    const [from, end, next] = leadsOf(viewport, article, found, place.index + 1, vertical, covered);
    return place.part < 0.5 ? from + place.part * 2 * (end - from) : end + (place.part * 2 - 1) * (next - end);
  }
  const box = lineMark(article, place)?.getBoundingClientRect();
  return box ? box.top + place.ratio * box.height + place.past - viewport.getBoundingClientRect().top : null;
}

/**
 * 横書きで、行の並びが変わる前に画面の上端の段と、その中のどこまで読んだかを控える。
 * 返した関数を並べ直した後に呼ぶと、同じ所を上端へ戻す。先頭の題が見えている間は動かさない。
 */
export function keepPlace(viewport: HTMLElement, article: HTMLElement): () => void {
  const index = currentAnchor(viewport, article);
  const mark = index === null ? null : marks(article)[index];
  if (!mark) return () => undefined;
  const place = placeIn(viewport, mark, index!);
  return () => { viewport.scrollTop += lineShift(viewport, article, place) ?? 0; };
}

/** 読み進んだ量。向きの取り決めに依らず、始まりからの距離で測る。 */
export function flowOffset(viewport: HTMLElement, vertical: boolean): number {
  if (!vertical) return viewport.scrollTop;
  // 縦書きは右から左へ進む。この engine では scrollLeft の最大値が本の
  // 始まりで、読み進むほど 0 に近づく（実測で確かめている）。
  return Math.max(0, viewport.scrollWidth - viewport.clientWidth - viewport.scrollLeft);
}

export function flowLength(viewport: HTMLElement, vertical: boolean): number {
  return vertical
    ? viewport.scrollWidth - viewport.clientWidth
    : viewport.scrollHeight - viewport.clientHeight;
}

/**
 * 本文を読み切るまでの長さ。読み終わりの欄（次に読む作品）は本文に数えない。
 *
 * 欄まで数えていたころは、本文を読み切っても残りの割合が出たままで、候補の下まで送らないと
 * 読了にならなかった。
 */
export function readingLength(viewport: HTMLElement, vertical: boolean): number {
  const whole = flowLength(viewport, vertical);
  const finish = viewport.querySelector(".reader-finish")?.getBoundingClientRect();
  if (!finish?.width || !finish.height) return whole;
  const frame = viewport.getBoundingClientRect();
  const ahead = vertical ? frame.left - finish.right : finish.top - frame.bottom;
  return Math.max(0, Math.min(whole, flowOffset(viewport, vertical) + ahead));
}

/** 本文を読み切ったか。 */
export function atReadingEnd(viewport: HTMLElement, vertical: boolean): boolean {
  return flowOffset(viewport, vertical) >= readingLength(viewport, vertical) - 2;
}

/** 本文の先頭へ戻す。 */
export function scrollToStart(viewport: HTMLElement, vertical: boolean, smooth = true): void {
  viewport.scrollTo({
    top: 0,
    left: vertical ? viewport.scrollWidth : 0,
    behavior: smooth ? "smooth" : "auto",
  });
}

/** 読み始めからの距離を指定して寄せる。向きの取り決めはここだけが知っている。 */
export function scrollToFlowOffset(viewport: HTMLElement, vertical: boolean, offset: number): void {
  const total = flowLength(viewport, vertical);
  const bounded = Math.max(0, Math.min(offset, Math.max(0, total)));
  if (vertical) viewport.scrollLeft = total - bounded;
  else viewport.scrollTop = bounded;
}

/**
 * 画面 1 枚ぶん読み進める（戻る）。
 *
 * 読む道具として当たり前の操作が、この画面には無かった。矢印も Space も
 * 本文を1行も動かさず、PageDown は**転送の都合で割られた 128KB のページ**を
 * まるごと飛ばしていた。押した人は、読んでいない十数画面を跳び越していた。
 */
export function scrollByScreen(viewport: HTMLElement, vertical: boolean, direction: 1 | -1): void {
  // 読んでいた行を見失わないよう、少しだけ重ねて送る。
  const overlap = 48;
  const step = Math.max(80, (vertical ? viewport.clientWidth : viewport.clientHeight) - overlap);
  viewport.scrollBy({
    top: vertical ? 0 : step * direction,
    // 縦書きは右から左へ進む。進む向きは scrollLeft が減る向き。
    left: vertical ? -step * direction : 0,
    behavior: "auto",
  });
}

/** これ以上は同じページに読むところが無い、という端。 */
export function atFlowEdge(viewport: HTMLElement, vertical: boolean, direction: 1 | -1): boolean {
  const offset = flowOffset(viewport, vertical);
  const total = flowLength(viewport, vertical);
  // 2px は端末ごとの端数。ここを 0 にすると最後の一押しが効かない。
  return direction === 1 ? offset >= total - 2 : offset <= 2;
}

/**
 * 画面の上端に見えている本文の書き出し。
 *
 * しおりの見出しが「3ページ・42%」だけでは、並んだときにどれがどれだか
 * 分からない。挟んだところに何が書いてあったかを一緒に憶えておく。
 */
export function excerptAt(viewport: HTMLElement | null, article: HTMLElement | null, vertical = false, covered = 0): string {
  if (!viewport || !article || typeof document === "undefined") return "";
  const box = viewport.getBoundingClientRect();
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (!text.data.trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(text);
    const rect = range.getBoundingClientRect();
    // 読み終えた側にあるものは飛ばす。縦書きでは「上」ではなく「右」が
    // 読み終えた側 ―― 上端で測っていたころは、どこに挟んでも本文の
    // 書き出しが控えられていた。
    if (vertical ? rect.right > box.right + 1 : rect.bottom < box.top + covered) continue;
    return text.data.trim().slice(0, 40);
  }
  return "";
}
