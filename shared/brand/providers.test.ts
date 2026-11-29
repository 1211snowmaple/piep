/// <reference types="node" />
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { PROVIDER_BRANDS } from "./providers";

it.each([
  "android/src/App.desktop.css",
  "android/src/WorkThumbnail.tsx",
  "src/styles/app.css",
  "src/features/dashboard/DashboardPage.tsx",
])("%s で取得元の基準色を直書きしない", (file) => {
  const source = readFileSync(file, "utf8").toLowerCase();
  const colors = Object.values(PROVIDER_BRANDS).map(({ color }) => color.toLowerCase());
  expect(colors.filter((color) => source.includes(color))).toEqual([]);
});
