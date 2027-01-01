import { expect, it } from "vitest";
import { keepMenuFocus } from "./menuFocus";

it("項目を押すと、処理の前にメニューを開いたボタンへ焦点を戻す", () => {
  document.body.innerHTML = `<button id="open">その他</button><div role="menu"><button role="menuitem" id="item">移動</button><button role="menuitem" id="stay" data-stays>切り替え</button></div>`;
  keepMenuFocus();
  const get = (id: string) => document.getElementById(id)!;
  get("open").focus();
  get("stay").focus();
  get("stay").click();
  expect(document.activeElement).toBe(get("stay"));
  get("item").focus();
  let during: Element | null = null;
  get("item").addEventListener("click", () => { during = document.activeElement; });
  get("item").click();
  expect(during).toBe(get("open"));
});
