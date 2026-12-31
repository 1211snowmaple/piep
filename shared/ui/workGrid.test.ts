import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { WORK_CARD_MIN_WIDTH } from "./workGrid";

it("カードの下限の幅は、CSS とスクリプトで同じ", () => {
  const css = readFileSync("shared/design/work-card.css", "utf8");
  expect(css).toContain(`--work-card-min: ${WORK_CARD_MIN_WIDTH}px;`);
});
