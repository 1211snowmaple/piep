import { expect, test, type Page } from "@playwright/test";
import { detailAudit } from "../shared/testing/detailAudit.mjs";
import { layoutAudit } from "../shared/testing/layoutAudit.mjs";

/**
 * 窓の形を変えても、はみ出し・切れ・重なりが無いことを全画面で数える。
 *
 * 見た目の基準画像は既定に近い三つの大きさだけを持つ。ここは画像を残さず、縦長・横長・低い窓・
 * とても広い窓・いちばん細い窓（tauri.conf.json の minWidth）を同じ物差しで見る。
 */
const SHAPES = [
  { name: "いちばん細い窓", width: 640, height: 480 },
  { name: "細い縦長", width: 640, height: 1100 },
  { name: "幅の中ほど", width: 800, height: 700 },
  { name: "縦長", width: 900, height: 1600 },
  { name: "少し狭い窓", width: 1024, height: 768 },
  { name: "既定", width: 1200, height: 800 },
  { name: "低く広い", width: 1600, height: 600 },
  { name: "超横長", width: 3440, height: 1440 },
  // 拡大率を上げると、窓の最小より狭くなる。使えなくならないことだけは守る。
  { name: "拡大したとき", width: 480, height: 900 },
] as const;

const ROUTES = [
  "/", "/library", "/library?tab=people", "/library?tab=series", "/library?tab=collections",
  "/works/101", "/works/101?tab=content", "/works/101?tab=assets", "/works/101?tab=history", "/works/101?tab=json",
  "/people/pixiv/8001234", "/series/pixiv/220041", "/collections/demo-long", "/reader/101", "/editor/101",
  "/save/pixiv", "/save/fanbox", "/epub", "/epub/templates",
  "/updates", "/updates?tab=deferred", "/updates?tab=targets", "/updates?tab=history", "/updates?tab=schedule",
  "/operations",
  ...["library", "connections", "server", "appearance", "search", "assist", "diagnostics", "advanced", "about"].map((section) => `/settings?section=${section}`),
];

// 形はここで決めるので、大きさや配色ごとの設定で繰り返さない。
test.beforeEach(async ({ page: _page }, testInfo) => {
  test.skip(testInfo.project.name !== "1200x800-light-100dpi");
});

for (const shape of SHAPES) {
  test(`${shape.name}（${shape.width}×${shape.height}）で、どの画面も崩れない`, async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: shape.width, height: shape.height });
    const broken: string[] = [];
    for (const route of ROUTES) {
      await page.goto(`/#${route}`);
      await page.reload();
      await expect(page.locator("#main-content")).toBeVisible();
      await expect(page.getByText("画面を読み込んでいます")).toHaveCount(0);
      // 幅を測って列を決める一覧が、二度目の描画まで終わるのを待つ。
      await page.waitForTimeout(400);
      const { found } = await page.evaluate(layoutAudit);
      const sideways = await page.evaluate(() => {
        const main = document.querySelector("#main-content");
        return main && main.scrollWidth > main.clientWidth + 1 ? [`MAIN-X ${main.scrollWidth}>${main.clientWidth}`] : [];
      });
      broken.push(...[...found, ...sideways, ...await page.evaluate(detailAudit)].map((line) => `${route}  ${line}`));
    }
    expect(broken).toEqual([]);
  });
}

/** 上に重ねて出す窓と引き出し。押す所が画面の外へ出ないこと。 */
const OVERLAYS: [string, string, (page: Page) => Promise<void>][] = [
  ["絞り込み", "/library", (page) => page.getByRole("button", { name: /絞り込み/ }).first().click()],
  ["検索・移動", "/library", (page) => page.keyboard.press("Control+k")],
  ["読書の表示設定", "/reader/101", (page) => page.getByRole("button", { name: "表示設定" }).click()],
  ["目次", "/reader/101", (page) => page.getByRole("button", { name: /目次/ }).first().click()],
  ["監視対象を追加", "/updates?tab=targets", (page) => page.getByRole("button", { name: /追加/ }).first().click()],
  ["サイドバー", "/library", (page) => page.getByRole("button", { name: /サイドバーを/ }).locator("visible=true").first().click()],
];
for (const shape of SHAPES.filter(({ width }) => width !== 1200)) {
  test(`${shape.name}（${shape.width}×${shape.height}）で、重ねて出す窓が画面に収まる`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: shape.width, height: shape.height });
    const broken: string[] = [];
    for (const [name, route, open] of OVERLAYS) {
      await page.goto(`/#${route}`);
      await page.reload();
      await expect(page.locator("#main-content")).toBeVisible();
      await expect(page.getByText("画面を読み込んでいます")).toHaveCount(0);
      await open(page);
      await page.waitForTimeout(400);
      const outside = await page.evaluate(() => [...document.querySelectorAll("[role=dialog],[role=menu],.app-nav,.mantine-Popover-dropdown")]
        .map((panel) => panel.getBoundingClientRect())
        .filter((box) => box.width > 0 && box.right > 1 && (box.left < -1 || box.top < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1))
        .map((box) => `${Math.round(box.left)},${Math.round(box.top)}〜${Math.round(box.right)},${Math.round(box.bottom)}`));
      const { found } = await page.evaluate(layoutAudit);
      broken.push(...[...outside.map((box) => `画面の外 ${box}`), ...found, ...await page.evaluate(detailAudit)].map((line) => `${name}  ${line}`));
    }
    expect(broken).toEqual([]);
  });
}
