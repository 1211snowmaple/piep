import { expect, test, type Page } from "@playwright/test";
import { detailAudit } from "../shared/testing/detailAudit.mjs";
import { layoutAudit } from "../shared/testing/layoutAudit.mjs";
import { serveAdmin, type AdminState } from "./adminFixture";

/**
 * 管理画面も、窓の形を変えて崩れないことを数える。携帯のブラウザで開く人も、
 * 横長の大きな画面に出したままにする人もいる。
 */
const SHAPES = [
  { width: 340, height: 700 }, { width: 412, height: 860 }, { width: 860, height: 412 }, { width: 700, height: 1000 },
  { width: 821, height: 600 }, { width: 1000, height: 700 }, { width: 1200, height: 800 }, { width: 1080, height: 1920 }, { width: 3440, height: 1440 },
] as const;
const PAGES = [["overview", "概要"], ["autosave", "自動保存"], ["watches", "更新監視"], ["library", "ライブラリとバックアップ"], ["devices", "端末"], ["records", "記録"], ["settings", "設定"], ["update-history", "更新の履歴"], ["account", "管理者アカウント"]] as const;
const STATES: AdminState[] = ["fine", "trouble", "first"];

// 形はここで決めるので、大きさや配色ごとの設定で繰り返さない。
test.beforeEach(async ({ page: _page }, testInfo) => {
  test.skip(testInfo.project.name !== "1200x800-light-100dpi");
});

for (const { width, height } of SHAPES) {
  test(`管理画面は ${width}×${height} で崩れない`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height });
    const broken: string[] = [];
    for (const state of STATES) {
      const open = await serveAdmin(page, state);
      for (const [name, title] of PAGES) {
        await open(name);
        await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
        await expect(page.locator(".mantine-Skeleton-root")).toHaveCount(0);
        const { found } = await page.evaluate(layoutAudit);
        const sideways = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 ? ["横に送れてしまう"] : []);
        broken.push(...[...found, ...sideways, ...await page.evaluate(detailAudit)].map((line) => `${state} ${name}  ${line}`));
      }
      await page.unrouteAll();
    }
    expect(broken).toEqual([]);
  });
}

const press = (name: string) => (page: Page) => page.getByRole("button", { name }).first().click();
const WINDOWS: [string, string, (page: Page) => Promise<void>][] = [
  ["保存した作品", "autosave", press("に保存した作品を見る")],
  ["接続の削除", "autosave", async (page) => { await press("pixiv の接続の操作")(page); await page.getByRole("menuitem", { name: "接続を削除" }).click(); }],
  ["時刻と残す数", "library", press("時刻と残す数")],
  ["保存先", "library", press("変更")],
  ["復元の方法", "library", async (page) => { await press("のバックアップの操作")(page); await page.getByRole("menuitem", { name: "復元の方法" }).click(); }],
  ["携帯を追加", "devices", press("携帯を追加")],
  ["名前を変更", "devices", async (page) => { await press("通勤用の携帯の操作")(page); await page.getByRole("menuitem", { name: "名前を変更" }).click(); }],
  ["送り先の追加", "settings", async (page) => { await press("送り先を追加")(page); await page.getByText("出来事を選ぶ").click(); }],
  ["送り先の変更", "settings", async (page) => { await press("notify.example.netの操作")(page); await page.getByRole("menuitem", { name: "変更" }).click(); }],
  ["停止の確認", "settings", press("停止")],
];
for (const { width, height } of [{ width: 340, height: 700 }, { width: 860, height: 412 }, { width: 1200, height: 800 }]) {
  test(`管理画面の窓は ${width}×${height} に収まる`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height });
    const open = await serveAdmin(page, "fine");
    const broken: string[] = [];
    for (const [name, route, show] of WINDOWS) {
      await open(route);
      await show(page);
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await page.waitForTimeout(300);
      const box = (await dialog.boundingBox())!;
      if (box.x < -1 || box.y < -1 || box.x + box.width > width + 1 || box.y + box.height > height + 1) broken.push(`${name} が画面の外に出る`);
      const { found } = await page.evaluate(layoutAudit);
      broken.push(...[...found.filter((line: string) => !line.startsWith("COVERED")), ...await page.evaluate(detailAudit)].map((line: string) => `${name}  ${line}`));
    }
    expect(broken).toEqual([]);
  });
}
