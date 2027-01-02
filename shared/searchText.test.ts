import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { foldText, matchesNames, ranksByRelevance, unsearchable } from "./searchText";

it("全角と半角、大文字と小文字を同じ語として探す", () => {
  expect(foldText("ＡＢＣ　物語")).toBe(foldText(" abc 物語"));
  expect(foldText("ｶﾞﾗｽの靴")).toBe("ガラスの靴");
});

it("除く語や絞り込みだけの検索には、関連度を付けない", () => {
  for (const text of ["", "-海", "－海 −空", "tag:海", '-tag:"長編 小説"', "author:花子 -冬"]) expect(ranksByRelevance(text)).toBe(false);
  for (const text of ["海", "海 -空", "-副題-", "tag:海 空", '"-海"']) expect(ranksByRelevance(text)).toBe(true);
});

it("名前の一覧でも除く語を効かせ、名前そのものの印は語として読む", () => {
  expect(matchesNames("－冬", "海の話")).toBe(true);
  expect(matchesNames("-冬", "海の話", "冬に集めた")).toBe(false);
  expect(matchesNames("海 -冬", "海の話", null)).toBe(true);
  expect(matchesNames("海 -冬", "山の話")).toBe(false);
  expect(matchesNames("夏 -冬", "夏 -冬")).toBe(true);
  expect(matchesNames("", "海")).toBe(true);
});

it("探す文字を、画面の側で直にそろえない", () => {
  // 見本の中の偽のサーバーは、画面ではない。
  const own = new Set(["shared/searchText.ts", "src/services/previewIpc.ts"]);
  const sources = ["src", "shared", "android/src"].flatMap((root) =>
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .map((path) => join(root, path).replace(/\\/g, "/"))
      .filter((path) => /\.tsx?$/.test(path) && !path.includes(".test.") && !path.startsWith("src/mocks/") && !own.has(path)));
  expect(sources.length).toBeGreaterThan(100);
  expect(sources.filter((path) => readFileSync(path, "utf8").includes("toLocaleLowerCase"))).toEqual([]);
});

it("記号と絵文字だけの検索語を見分ける", () => {
  for (const text of ["♥", "🔥", "…", "!!!"]) expect(unsearchable(text)).toBe(true);
  for (const text of ["", " ", "♥ 魔法", "-少女", "2", "ー々あ"]) expect(unsearchable(text)).toBe(false);
});
