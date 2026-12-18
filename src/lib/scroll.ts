/** 固定ヘッダーの下をスクロールさせる要素。 */
const VIEWPORT_SELECTOR = ".app-main";

/** 固定ヘッダーに隠れず、節の先頭に見える上の余白。 */
const DEFAULT_GAP = 12;

/**
 * IPC から一ページぶんの行が届いて一覧の高さが戻るのを待つ。
 * 古い復元で読んでいる人のスクロールを戻さないよう、待つ長さに上限を設ける。
 */
const SETTLE_MS = 1200;

/** 次の行を待っているだけか、一覧の高さが落ち着いたかを見分ける間隔。 */
const QUIET_MS = 250;

/** 位置が復元できたとみなすまで、その位置が続くフレーム数。 */
const STABLE_FRAMES = 3;

/** 固定ヘッダーにフォーカスがあっても本文を動かすキー。 */
const PAGE_SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End"]);

/** 入力欄などが使っていない場合に本文を動かすキー。 */
const CONDITIONAL_SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", " ", "Spacebar"]);

function eventTarget(event: Event): Element | null {
  return event.target instanceof Element ? event.target : null;
}

function isEditable(target: Element | null): boolean {
  if (!target) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='combobox']"));
}

function isInteractive(target: Element | null): boolean {
  if (!target) return false;
  return Boolean(target.closest("button, a, summary, [role='button'], [role='link'], [role='tab'], [role='menuitem'], [role='option'], [role='slider'], [role='switch']"));
}

/**
 * AppFrame の枠を動かす操作を監視する。メニューのタップや固定ヘッダーでの
 * 文字入力で復元を止めると、仮想一覧の行が増えている途中で復元が切れる。
 * ポインター・タッチ・ホイールは枠の中で始まったものを拾う。
 * ページ移動キーは固定ヘッダーにフォーカスがあっても本文を動かすため、窓で拾う。
 */
export function listenForScrollIntent(viewport: HTMLElement, onIntent: () => void): () => void {
  const withinViewport = (event: Event) => {
    const target = eventTarget(event);
    if (target && (target === viewport || viewport.contains(target))) onIntent();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const target = eventTarget(event);
    if (isEditable(target)) return;
    if (PAGE_SCROLL_KEYS.has(event.key)) {
      onIntent();
      return;
    }
    // 空白キーと矢印キーは、入力欄やボタンで使っているときは本文の移動に数えない。
    if (CONDITIONAL_SCROLL_KEYS.has(event.key) && !isInteractive(target)) onIntent();
  };
  window.addEventListener("wheel", withinViewport, { passive: true });
  window.addEventListener("touchstart", withinViewport, { passive: true });
  window.addEventListener("pointerdown", withinViewport, { passive: true });
  window.addEventListener("keydown", onKeyDown);
  return () => {
    window.removeEventListener("wheel", withinViewport);
    window.removeEventListener("touchstart", withinViewport);
    window.removeEventListener("pointerdown", withinViewport);
    window.removeEventListener("keydown", onKeyDown);
  };
}

function viewportFor(element: HTMLElement): HTMLElement | null {
  return element.closest<HTMLElement>(VIEWPORT_SELECTOR);
}

function offsetOf(element: HTMLElement, viewport: HTMLElement, gap: number): number {
  const top = element.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop - gap;
  return Math.max(0, top);
}

/**
 * ボタンを押した処理から呼ぶ。設定値の変化を監視すると、画面を開いた直後に
 * 設定を読み戻しただけで、まだ読んでいない作者の紹介を飛ばしてしまう。
 */

/** 新しい一覧を表示する先頭へ戻す。 */
export function scrollViewportToTop(within: HTMLElement | null | undefined): void {
  const viewport = within ? viewportFor(within) : document.querySelector<HTMLElement>(VIEWPORT_SELECTOR);
  viewport?.scrollTo({ top: 0, left: 0 });
}

/**
 * 節の先頭をヘッダーのすぐ下に置く。行が届くまでは高さが足りず、ブラウザーが
 * 設定した位置を縮めるため、短い間だけ位置を計算し直して当てる。
 */
export function scrollRegionIntoView(element: HTMLElement | null | undefined, gap = DEFAULT_GAP): () => void {
  const viewport = element && viewportFor(element);
  if (!element || !viewport) return () => undefined;
  let frame = 0;
  const deadline = performance.now() + SETTLE_MS;
  let stopListening: () => void = () => undefined;
  const stop = () => {
    cancelAnimationFrame(frame);
    stopListening();
  };
  const apply = () => {
    const target = offsetOf(element, viewport, gap);
    viewport.scrollTo({ top: target, left: 0 });
    if (Math.abs(viewport.scrollTop - target) <= 1 || performance.now() >= deadline) {
      stop();
      return;
    }
    frame = requestAnimationFrame(apply);
  };
  // 手でスクロールし始めたら位置の調整を止める。PageDown は固定ヘッダーに
  // フォーカスがあってもこの枠を動かすため、窓で操作を拾う。
  stopListening = listenForScrollIntent(viewport, stop);
  apply();
  return stop;
}

/**
 * タブの中身が入れ替わる間も、画面の中で見えている位置を保つ。
 * 新しい行が届くまでは一時的に文書が短くなり、ブラウザーが位置を先頭側へ詰める。
 *
 * 押した直後にはまだ位置が動いていない。最初の一致で終了すると、
 * 中身が変わる前に復元を打ち切ってしまう。位置が数フレーム続き、
 * 高さも落ち着いたら止める。読み込み表示が短く、その高さが静かな間は
 * 位置が保てないので、期限まで実際の行を待つ。
 */
export function holdRegionInPlace(element: HTMLElement | null | undefined): () => void {
  const viewport = element && viewportFor(element);
  if (!element || !viewport) return () => undefined;
  // 節がいま画面のどこに見えるかを控え、フレームごとにその間隔を保つ位置を計算する。
  const gap = element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  let frame = 0;
  let held = 0;
  let height = viewport.scrollHeight;
  let quietSince = performance.now();
  const deadline = performance.now() + SETTLE_MS;
  let stopListening: () => void = () => undefined;
  const stop = () => {
    cancelAnimationFrame(frame);
    stopListening();
  };
  const apply = () => {
    const target = offsetOf(element, viewport, gap);
    viewport.scrollTo({ top: target, left: 0 });
    const now = performance.now();
    if (viewport.scrollHeight !== height) { height = viewport.scrollHeight; quietSince = now; }
    held = Math.abs(viewport.scrollTop - target) <= 1 ? held + 1 : 0;
    if ((held >= STABLE_FRAMES && now - quietSince >= QUIET_MS) || now >= deadline) {
      stop();
      return;
    }
    frame = requestAnimationFrame(apply);
  };
  stopListening = listenForScrollIntent(viewport, stop);
  apply();
  return stop;
}
