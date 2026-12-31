import { afterEach, describe, expect, it, vi } from "vitest";
import { fitSummary } from "./fitSummary";

/** 上下 9px の余白、18px の行、紹介の上に 7px。題と作者とタグが `used` を使う。 */
function card(used: number, height = 162) {
  const body = document.createElement("div");
  body.innerHTML = "<div>題</div><div data-summary>紹介</div><div>タグ</div>";
  const [title, slot, tags] = [...body.children] as HTMLElement[];
  Object.defineProperty(body, "clientHeight", { value: height });
  title.getBoundingClientRect = () => new DOMRect(0, 20, 100, used / 2);
  tags.getBoundingClientRect = () => new DOMRect(0, 20 + used / 2, 100, used / 2);
  vi.spyOn(window, "getComputedStyle").mockReturnValue({ lineHeight: "18px", marginTop: "7px", paddingTop: "9px", paddingBottom: "9px" } as CSSStyleDeclaration);
  return { body, slot };
}

describe("紹介の行数", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["題が一行", 79, "2"],
    ["ちょうど二行ぶん", 101, "2"],
    ["一行ぶん", 119, "1"],
    ["端数の丸め", 119.4, "1"],
    ["残りなし", 137, "0"],
    ["名前が長くて下限を越えた", 170, "0"],
  ])("%s なら %d を使って %s 行", (_case, used, lines) => {
    const { body, slot } = card(used);
    fitSummary(body);
    expect(slot.getAttribute("data-lines")).toBe(lines);
  });

  it("並んでいないカードは測らず、削らない", () => {
    const { body, slot } = card(170, 0);
    fitSummary(body);
    expect(slot.hasAttribute("data-lines")).toBe(false);
  });
});
