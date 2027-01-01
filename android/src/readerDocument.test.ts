import { expect, it, vi } from "vitest";
import { fillDocumentImages } from "./readerDocument";

it("画像の番号 0 は読み込み、空や数でない番号は読めない印にする", async () => {
  const root = document.body.appendChild(document.createElement("div"));
  root.innerHTML = `<div class="online-document"><img data-asset-id="0" alt="a"><img data-asset-id="2" alt="b"><img data-asset-id="" alt="c"><img data-asset-id="x" alt="d"><img alt="e"></div>`;
  const asked: number[] = [];
  await fillDocumentImages({
    root,
    scroller: null,
    source: (assetId) => { asked.push(assetId); return `https://example.test/${assetId}`; },
    isCancelled: () => false,
    isSnapshotChange: () => false,
    onSnapshotChanged: () => {},
  });
  expect(asked).toEqual([0, 2]);
  expect([...root.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual(["https://example.test/0", "https://example.test/2"]);
  expect(root.querySelectorAll(".reader-missing-image")).toHaveLength(3);
  root.remove();
});

it("画面より上の絵が届いて伸びた分だけ送り、読んでいる行を動かさない", async () => {
  let resized = () => {};
  vi.stubGlobal("ResizeObserver", class { constructor(run: () => void) { resized = run; } observe() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  const root = document.body.appendChild(document.createElement("div"));
  root.innerHTML = `<div class="online-document"><img data-asset-id="0" alt="a"><img data-asset-id="1" alt="b"><img data-asset-id="2" alt="c"></div>`;
  const heights = new Map([...root.querySelectorAll("img")].map((image) => [image as Element, 100]));
  const box = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    let top = -root.scrollTop;
    for (const [image, height] of heights) { if (image === this) return new DOMRect(0, top, 0, height); top += height; }
    return new DOMRect(0, 0, 0, 500);
  });
  root.scrollTop = 150;
  await fillDocumentImages({ root, scroller: root, source: () => "https://example.test/", isCancelled: () => false, isSnapshotChange: () => false, onSnapshotChanged: () => {} });
  const [above, across, below] = heights.keys();
  // 上の一枚が 300px、画面にかかる一枚と下の一枚も伸びる。送るのは上の 200px だけ。
  heights.set(above, 300); heights.set(across, 400); heights.set(below, 900);
  resized();
  expect(root.scrollTop).toBe(350);
  box.mockRestore();
  vi.unstubAllGlobals();
  root.remove();
});
