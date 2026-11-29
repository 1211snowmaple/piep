// @vitest-environment jsdom
import { expect, it } from "vitest";
import { fitTagRow, visibleTagCount } from "./tagRow";

it("タグと間隔を足し、残りがある間だけ残件数の幅を空ける", () => {
  const widths = [30, 30, 30];
  const overflowWidth = () => 20;
  expect(visibleTagCount({ widths, available: 98, gap: 4, overflowWidth })).toBe(3);
  expect(visibleTagCount({ widths, available: 88, gap: 4, overflowWidth })).toBe(2);
  expect(visibleTagCount({ widths, available: 87, gap: 4, overflowWidth })).toBe(1);
});

it("省略表示では残件数に応じた幅を使い、最後の一件は残件数に含める", () => {
  const widths = [30, 30, 30];
  const overflowWidth = (hidden: number) => hidden === 2 ? 25 : 20;
  expect(visibleTagCount({ widths, available: 88, gap: 4, limit: 2, overflowWidth })).toBe(2);
  expect(visibleTagCount({ widths, available: 200, gap: 4, limit: 2, overflowWidth })).toBe(2);
});

it("先頭が長くても一件は残し、タグがなければ空にする", () => {
  expect(visibleTagCount({ widths: [120, 30], available: 20, gap: 4 })).toBe(1);
  expect(visibleTagCount({ widths: [], available: 20, gap: 4 })).toBe(0);
});

it("上限がタグの数より大きくても、存在する幅だけを数える", () => {
  expect(visibleTagCount({ widths: [30, 30], available: 64, gap: 4, limit: 4 })).toBe(2);
});

/** 札の幅を文字数から決める、並びの無い試験環境向けの行。 */
function fakeRow(tags: string[], available: number, gap: number) {
  const row = document.createElement("span");
  const widthOf = (element: HTMLElement) => element.hasAttribute("data-hidden") ? 0 : (element.textContent ?? "").length * 10;
  for (const tag of tags) {
    const item = document.createElement("span");
    item.dataset.tag = "";
    item.textContent = tag;
    Object.defineProperty(item, "offsetWidth", { get: () => widthOf(item) });
    row.append(item);
  }
  const overflow = document.createElement("span");
  overflow.dataset.tagOverflow = "";
  overflow.append(document.createTextNode("+0"));
  const reactText = overflow.firstChild;
  Object.defineProperty(overflow, "offsetWidth", { get: () => widthOf(overflow) });
  row.append(overflow);
  Object.defineProperty(row, "clientWidth", { get: () => available });
  Object.defineProperty(row, "scrollWidth", {
    get: () => {
      const shown = [...row.children].filter((child) => !child.hasAttribute("data-hidden")) as HTMLElement[];
      return shown.reduce((sum, child) => sum + child.offsetWidth, 0) + gap * Math.max(0, shown.length - 1);
    },
  });
  return { row, overflow, reactText };
}

it("行の札を測って残りの数を書き、+9 と +10 の幅の違いも見る", () => {
  // 札は 30 幅。残りの札は「+9」で 20、「+10」で 30。
  const tags = Array.from({ length: 12 }, (_, index) => `t${String(index).padStart(2, "0")}`);
  const { row, overflow, reactText } = fakeRow(tags, 30 + 4 + 30 + 4 + 30, 4);
  // 2件なら残り10で 30+4+30+4+30 = 98、ちょうど収まる。3件なら残り9で 30*3+4*3+20 = 122 で超える。
  expect(fitTagRow(row, 4)).toBe(2);
  expect(overflow.textContent).toBe("+10");
  expect(overflow.firstChild).toBe(reactText);
  expect(row.hasAttribute("data-overflow")).toBe(true);
  expect([...row.querySelectorAll("[data-tag]")].map((item) => item.hasAttribute("data-hidden"))).toEqual(
    tags.map((_, index) => index >= 2),
  );
});

it("全部収まれば残りの札を隠し、並ぶ前は何もしない", () => {
  const { row, overflow } = fakeRow(["aaa", "bbb"], 64, 4);
  expect(fitTagRow(row, 4)).toBe(2);
  expect(overflow.hasAttribute("data-hidden")).toBe(true);
  expect(row.hasAttribute("data-overflow")).toBe(false);
  expect(fitTagRow(fakeRow(["aaa"], 0, 4).row, 4)).toBeNull();
});
