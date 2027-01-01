import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { useBackLayer } from "./backLayer";

type BackWindow = Window & { piepAndroidLayerBack?: () => boolean };
const back = () => { let handled: boolean | undefined; act(() => { handled = (window as BackWindow).piepAndroidLayerBack?.(); }); return handled; };

function Layer({ open, onBack }: { open: boolean; onBack: () => void }) {
  useBackLayer(open, onBack);
  return null;
}

afterEach(cleanup);

it("後から開いた面から閉じ、下の面の受け口を消さない", () => {
  const closed: string[] = [];
  const view = (menu: boolean, selecting = true) => <><Layer open={selecting} onBack={() => closed.push("選択")} /><Layer open={menu} onBack={() => closed.push("並び替え")} /></>;
  const { rerender } = render(view(false));
  rerender(view(true));
  expect(back()).toBe(true);
  rerender(view(false));
  expect(back()).toBe(true);
  expect(closed).toEqual(["並び替え", "選択"]);
  rerender(view(false, false));
  expect(back()).toBeUndefined();
});
