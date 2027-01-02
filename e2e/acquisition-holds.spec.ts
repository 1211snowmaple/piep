import { expect, test } from "@playwright/test";

test("deferred shelf remains reachable without changing watch settings", async ({ page }, testInfo) => {
  await page.goto("/#/updates");
  await page.getByRole("tab", { name: "保留", exact: true }).click();
  await expect(page.getByRole("heading", { name: "保留の作品はありません" })).toBeVisible();
  const widths = await page.evaluate(() => ({ actual: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }));
  expect(widths.actual).toBeLessThanOrEqual(widths.viewport + 1);
  await page.screenshot({ path: testInfo.outputPath("acquisition-holds.png"), fullPage: true });
});

test("updates includes the reversible hold shelf in its layout", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "Layout baselines use one scale per size and theme");
  await page.addInitScript(() => {
    localStorage.setItem("piep.nav-railed", "false");
    localStorage.setItem("piep.library-view", "gallery");
  });
  // 見本の確認は 8月2日。時計を止めないと、撮った日で「今日」と年月日が入れ替わる。
  await page.clock.setFixedTime(new Date("2026-08-02T03:05:00Z"));
  await page.goto("/#/library");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  await page.goto("/#/updates");
  await expect(page.getByRole("heading", { name: "新作・改稿" })).toBeVisible();
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
  await expect(page).toHaveScreenshot("updates.png", { fullPage: true });
});
