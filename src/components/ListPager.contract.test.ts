import { expect, it, vi } from "vitest";
import { MAX_NUMBERED_OFFSET } from "@shared/mobileApi";
import { maxDirectNumberedPage } from "@/components/ListPager";

vi.mock("@shared/mobileApi", () => ({ MAX_NUMBERED_OFFSET: 120 }));

it("番号ページの上限は生成された検索契約に従う", () => {
  expect(maxDirectNumberedPage(20)).toBe(Math.floor(MAX_NUMBERED_OFFSET / 20) + 1);
});
