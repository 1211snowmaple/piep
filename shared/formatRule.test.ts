import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

/** 日付と数の書き方は `shared/format.ts` だけが決める。画面ごとに直に整えると、同じ日が何通りにも見える。 */
it("日付と数を、画面の側で直に整えない", () => {
  const own = new Set(["shared/format.ts"]);
  const sources = ["src", "shared", "android/src"].flatMap((root) =>
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .map((path) => join(root, path).replace(/\\/g, "/"))
      .filter((path) => /\.tsx?$/.test(path) && !path.includes(".test.") && !own.has(path)));
  expect(sources.length).toBeGreaterThan(100);
  const direct = sources.filter((path) => /\.toLocale(?:Date|Time)?String\(|Intl\.(?:DateTime|Number|RelativeTime)Format/.test(readFileSync(path, "utf8")));
  expect(direct).toEqual([]);
});
