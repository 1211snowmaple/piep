import { describe, expect, it } from "vitest";
import { splitSeriesTitle } from "./workTitle";

describe("続き物の題", () => {
  it.each([
    ["放課後の温室と十一の鍵　第七話", "放課後の温室と十一の鍵", "第七話"],
    ["境界線の向こう側で会いましょう　～眠り姫と二人の測量士～(3)", "境界線の向こう側で会いましょう", "～眠り姫と二人の測量士～(3)"],
    ["星を編む人 第十二話", "星を編む人", "第十二話"],
    ["旅の記録：番外編 夏", "旅の記録", "番外編 夏"],
  ])("%s は話数から始まる続きを題にする", (title, series, rest) => {
    expect(splitSeriesTitle(title, series)).toEqual({ lead: series, rest });
  });

  it.each([
    ["題とシリーズ名が同じ", "冬の標本", "冬の標本"],
    ["副題だけで話数が無い", "冬の標本 ―A specimen of winter―", "冬の標本"],
    ["続きが短い", "冬の標本 二", "冬の標本"],
    ["語の途中", "星空の下で 第1話", "星"],
    ["年は話数ではない", "日記 2026年の夏", "日記"],
    ["シリーズ名から始まらない", "第七話 温室", "放課後の温室"],
    ["シリーズが無い", "忘れ物", null],
  ])("%s なら分けない", (_reason, title, series) => {
    expect(splitSeriesTitle(title, series)).toEqual({ lead: "", rest: title });
  });
});
