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
