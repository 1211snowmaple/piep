import { useLocalStorage } from "@mantine/hooks";
import type { LibrarySearchMode } from "@/types/library";

export const searchModes = [
  { value: "smart", label: "標準検索", description: "表記の違いを補って、タイトル・作者・タグ・本文から探します" },
  { value: "exact", label: "キーワード検索", description: "入力した言葉をそのまま含む作品だけを探します" },
  { value: "semantic", label: "意味検索", description: "文章の内容が近い作品を探します。最新の版だけが対象です" },
] as const;

export function parseSearchMode(value: unknown): LibrarySearchMode {
  return value === "exact" || value === "semantic" ? value : "smart";
}

export function useDefaultSearchMode() {
  const [value, setValue] = useLocalStorage<string>({ key: "piep.default-search-mode", defaultValue: "smart", getInitialValueInEffect: false });
  return [parseSearchMode(value), (next: LibrarySearchMode) => setValue(next)] as const;
}
