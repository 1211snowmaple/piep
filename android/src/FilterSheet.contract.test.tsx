import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FilterSheet } from "./FilterSheet";
import { defaultPcSearch } from "./pcApi";

// 生成側で語彙を絞り、画面の選択肢も追従することを確かめる。
vi.mock("@shared/mobileApi", () => ({
  SEARCH_CONTENT_TYPES: ["file", "novel"],
  SEARCH_SOURCES: ["fanbox"],
}));

afterEach(cleanup);

it("取得元・種類の選択肢は生成された検索契約の語彙と順序に従う", () => {
  const onApply = vi.fn();
  render(<FilterSheet criteria={defaultPcSearch} onApply={onApply} onClose={() => {}} />);
  const kinds = within(screen.getByRole("group", { name: "種類" }));
  const sources = within(screen.getByRole("group", { name: "取得元" }));
  expect(kinds.getAllByRole("button").map((button) => button.textContent)).toEqual(["すべて", "ファイル", "小説"]);
  expect(sources.getAllByRole("button").map((button) => button.textContent)).toEqual(["すべて", "FANBOX"]);
  fireEvent.click(kinds.getByRole("button", { name: "ファイル" }));
  fireEvent.click(sources.getByRole("button", { name: "FANBOX" }));
  fireEvent.click(screen.getByRole("button", { name: "適用" }));
  expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ contentType: "file", source: "fanbox" }));
});
