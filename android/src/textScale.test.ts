import { afterEach, expect, it, vi } from "vitest";
import { applyTextScale } from "./textScale";

afterEach(() => { vi.restoreAllMocks(); document.documentElement.removeAttribute("style"); });

const measure = (plain: number, shown: number) => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ font: "", measureText: () => ({ width: plain }) } as unknown as never);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ width: shown } as DOMRect);
  applyTextScale();
  return document.documentElement.style.getPropertyValue("--piep-text-scale");
};

it("描かれた字の幅から、端末で文字を大きくした倍率を求める", () => {
  expect(measure(1000, 1600)).toBe("1.6");
  expect(document.querySelector("span")).toBeNull();
});

it("小さくしたときや測れないときは、幅を縮めない", () => {
  expect(measure(1000, 850)).toBe("1");
  expect(measure(0, 0)).toBe("1");
});
