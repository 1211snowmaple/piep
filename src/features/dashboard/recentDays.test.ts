import { describe, expect, it } from "vitest";
import type { ShelfEntry } from "@/types/library";
import { dayName, recentSections } from "./recentDays";

let next = 0;
const work = (savedAt: string, author: string, source = "pixiv") => ({
  id: String(++next), savedAt: `${savedAt}T12:00:00`, authorId: author, authorName: author, source,
}) as ShelfEntry;
const many = (count: number, savedAt: string) => Array.from({ length: count }, (_, index) => work(savedAt, `作者${index}`));

describe("recentSections", () => {
  it("保存の多い日はその日だけでまとめる", () => {
    const found = recentSections([...many(5, "2026-12-30"), ...many(4, "2026-12-29")], false);
    expect(found.map(({ from, to, works }) => [from, to, works.length])).toEqual([
      ["2026-12-30", "2026-12-30", 5],
      ["2026-12-29", "2026-12-29", 4],
    ]);
  });

  it("保存の少ない日は前の日と合わせ、日の途中では分けない", () => {
    const found = recentSections([...many(1, "2026-12-30"), ...many(6, "2026-12-28"), ...many(2, "2026-12-20")], false);
    expect(found.map(({ from, to, works }) => [from, to, works.length])).toEqual([
      ["2026-12-28", "2026-12-30", 7],
      ["2026-12-20", "2026-12-20", 2],
    ]);
  });

  it("同じ作者の三作品からは一枚にまとめ、取得元が違えば分ける", () => {
    const works = [
      work("2026-12-30", "甲"), work("2026-12-30", "乙"), work("2026-12-30", "甲"),
      work("2026-12-30", "甲"), work("2026-12-30", "乙"), work("2026-12-30", "甲", "fanbox"),
    ];
    const [section] = recentSections(works, false);
    expect(section.cards.map((card) => card.length)).toEqual([3, 1, 1, 1]);
  });

  it("続きが棚にあるときは、最後のまとまりの数を言い切らない", () => {
    const works = [...many(4, "2026-12-30"), ...many(4, "2026-12-29")];
    expect(recentSections(works, true).map((section) => section.complete)).toEqual([true, false]);
    expect(recentSections(works, false).map((section) => section.complete)).toEqual([true, true]);
  });
});

it("今日と昨日だけを言葉で言う", () => {
  const now = new Date(2027, 0, 1, 9);
  expect(dayName("2027-01-01", now)).toBe("今日");
  expect(dayName("2026-12-31", now)).toBe("昨日");
  expect(dayName("2026-12-30", now)).toBeNull();
});
