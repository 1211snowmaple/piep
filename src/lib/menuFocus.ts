/**
 * メニューの項目を押したら、項目の処理より先に、メニューを開いたボタンへ焦点を戻す。
 *
 * 項目はメニューと一緒に消える。項目から開いた窓は、閉じたときに「開く前に焦点のあった所」へ
 * 戻すので、そのままだと戻り先が無く、キーボードの位置が頁の先頭へ飛ぶ。
 * 押しても閉じない項目（`data-stays`）は、焦点を動かさない。
 */
export function keepMenuFocus(): void {
  // 吹き出しで包んだボタンには `aria-controls` が届かない。メニューの外で最後に焦点を受けたボタンを使う。
  let opener: HTMLElement | null = null;
  document.addEventListener("focusin", (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLElement>("button, [role=button]") : null;
    if (button && !button.closest("[role=menu]")) opener = button;
  });
  document.addEventListener("click", (event) => {
    const item = event.target instanceof Element ? event.target.closest("[role^=menuitem]:not([data-stays])") : null;
    if (item?.closest("[role=menu]") && opener?.isConnected) opener.focus({ preventScroll: true });
  }, true);
}

/**
 * 押した物が処理の間だけ押せなくなったら、押せるようになったときに焦点を返す。
 *
 * 押せなくなった物は焦点を失い、キーボードの位置が頁の先頭へ飛ぶ。待つ間に別の所を触っていれば返さない。
 */
export function keepFocusWhileBusy(): void {
  let held: Element | null = null;
  document.addEventListener("focusin", (event) => { held = event.target instanceof Element ? event.target : null; });
  document.addEventListener("pointerdown", (event) => {
    if (held && event.target instanceof Node && !held.contains(event.target)) held = null;
  }, true);
  new MutationObserver((changes) => {
    for (const { target } of changes) {
      if (target !== held || !(target instanceof HTMLElement) || target.hasAttribute("disabled")) continue;
      if (document.activeElement === null || document.activeElement === document.body) target.focus({ preventScroll: true });
    }
  }).observe(document.documentElement, { subtree: true, attributeFilter: ["disabled"] });
}
