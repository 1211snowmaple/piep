import { expect, it } from "vitest";
import { compareShelfWorkKeys, publishedSortTime, shelfWorkSortKeys } from "./workSort";

it("公開日を優先し、欠損時は保存日を使う", () => {
  const savedAt = "2026-02-01T00:00:00Z";
  expect(publishedSortTime("2026-01-01T09:00:00+09:00", savedAt)).toBe(Date.UTC(2026, 0, 1));
  expect(publishedSortTime(null, savedAt)).toBe(Date.UTC(2026, 1, 1));
  expect(publishedSortTime("不明", savedAt)).toBe(Date.UTC(2026, 1, 1));
  expect(publishedSortTime("1970-01-01T00:00:00Z", savedAt)).toBe(0);
});

const date = (day: number) => `2026-01-0${day}T00:00:00Z`;
const sample = [
  {
    id: "4", savedAt: date(4), sourceCreatedAt: date(2), sourceUpdatedAt: null, title: "雨", authorName: "Beta",
    textLength: 10, logicalSize: 20, assetCount: 1, currentVersion: 3, seriesPosition: null,
  },
  {
    id: "2", savedAt: date(2), sourceCreatedAt: date(1), sourceUpdatedAt: date(4), title: "alpha", authorName: "春",
    textLength: 40, logicalSize: 30, assetCount: 0, currentVersion: 2, seriesPosition: 2,
  },
  {
    id: "5", savedAt: date(1), sourceCreatedAt: null, sourceUpdatedAt: null, title: "𠮷野", authorName: "Ｂeta",
    textLength: 20, logicalSize: 10, assetCount: 1, currentVersion: 1, seriesPosition: 1,
  },
  {
    id: "3", savedAt: date(2), sourceCreatedAt: null, sourceUpdatedAt: null, title: "Ａの夜", authorName: "beta",
    textLength: 20, logicalSize: 30, assetCount: 3, currentVersion: 1, seriesPosition: null,
  },
  {
    id: "1", savedAt: date(3), sourceCreatedAt: null, sourceUpdatedAt: null, title: "ALPHA", authorName: "春",
    textLength: 40, logicalSize: 10, assetCount: 3, currentVersion: 2, seriesPosition: 2,
  },
];

// work_list.rs の ORDER BY 式と、式が同値なら work_id を同じ向きで比較する規則から昇順を求める。
// NOCASE が同一視するのは ASCII の大小文字だけ。シリーズ位置は保存版の最小値、欠損は i64::MAX。
const sqlOrders = {
  saved: ["saved_at", "52314"],
  published: ["coalesce(published_at,saved_at)", "25341"],
  updated: ["coalesce(updated_at,published_at,saved_at)", "53412"],
  title: ["title COLLATE NOCASE", "12435"],
  author: ["author_name COLLATE NOCASE", "34125"],
  length: ["text_length", "43512"],
  size: ["logical_size", "15423"],
  media: ["media_count", "24513"],
  version: ["version_number", "35124"],
  series_order: ["printf('%020d|%020d',coalesce(min_position,9223372036854775807),coalesce(published_at,saved_at))", "52134"],
} satisfies Record<keyof typeof shelfWorkSortKeys, [sql: string, ascending: string]>;

for (const field of Object.keys(sqlOrders) as (keyof typeof sqlOrders)[]) {
  const [expression, ascending] = sqlOrders[field];
  it(`${field} を棚の ORDER BY ${expression}, work_id と同じ順に並べる`, () => {
    const keys = sample.map((row) => [shelfWorkSortKeys[field](row), row.id] as const);
    const ids = (direction: "asc" | "desc") => [...keys]
      .sort((left, right) => compareShelfWorkKeys(left, right, direction)).map(([, id]) => id);
    expect(ids("asc")).toEqual([...ascending]);
    expect(ids("desc")).toEqual([...ascending].reverse());
  });
}
