import { expect, it } from "vitest";
import { keepFocusWhileBusy, keepMenuFocus } from "./menuFocus";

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

it("処理の間だけ押せなくなった物へ、終わったら焦点を返す。待つ間に別の所を触っていれば返さない", async () => {
  keepFocusWhileBusy();
  document.body.innerHTML = '<button id="save">保存</button><p id="text">文</p>';
  const save = document.querySelector<HTMLButtonElement>("#save")!;
  const busy = async (during?: () => void) => {
    save.focus();
    save.blur();
    save.disabled = true;
    during?.();
    save.disabled = false;
    await new Promise((resolve) => setTimeout(resolve));
  };
  await busy();
  expect(document.activeElement).toBe(save);
  await busy(() => document.querySelector("#text")!.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  expect(document.activeElement).toBe(document.body);
});
