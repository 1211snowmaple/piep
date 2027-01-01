import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { foldText, unsearchable } from "./searchText";

it("全角と半角、大文字と小文字を同じ語として探す", () => {
  expect(foldText("ＡＢＣ　物語")).toBe(foldText(" abc 物語"));
  expect(foldText("ｶﾞﾗｽの靴")).toBe("ガラスの靴");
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
