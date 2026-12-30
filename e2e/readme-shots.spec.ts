import { test, type Page } from "@playwright/test";

/**
 * README 用の画像を撮る。作品・作者・仕事はすべてブラウザー用の見本を使う。
 *
 *   npx playwright test readme-shots --project=1440x900-light-200dpi --project=1440x900-dark-200dpi
 */
const projects = ["1440x900-light-200dpi", "1440x900-dark-200dpi"];

// 最初の Vite の起動では画面ごとの組み立てもあり、明色の 10 画面を撮ると既定の 30 秒を超えることがある。
test.describe.configure({ timeout: 90_000 });

type ShotTheme = "light" | "dark";

/** 画面名、URL、描画を確かめる文言、撮影するテーマ。 */
const shots: ReadonlyArray<
  readonly [name: string, route: string, visibleText: string, themes: readonly ShotTheme[]]
> = [
  ["home", "/#/", "最近保存した作品", ["light"]],
  ["library", "/#/library", "作品", ["light", "dark"]],
  ["library-people", "/#/library?tab=people", "作者・クリエイター", ["light"]],
  ["work", "/#/works/101", "雨上がりの図書室で", ["light"]],
  ["reader", "/#/reader/101", "雨上がりの図書室で", ["light", "dark"]],
  ["editor", "/#/editor/101", "雨上がりの図書室で", ["light"]],
  ["updates", "/#/updates", "新作・改稿", ["light"]],
  ["epub", "/#/epub", "EPUB書き出し", ["light"]],
  ["diagnostics", "/#/settings?section=diagnostics", "索引と台帳", ["light"]],
  ["settings", "/#/settings?section=appearance", "表示と操作", ["light"]],
];

test("capture readme screenshots", async ({ page }, testInfo) => {
  test.skip(!projects.includes(testInfo.project.name), "The README is shot at one size, in both themes");
  const theme = testInfo.project.name.includes("dark") ? "dark" : "light";
  await page.addInitScript(() => {
    localStorage.setItem("piep.nav-railed", "false");
    localStorage.setItem("piep.library-view", "gallery");
    localStorage.setItem("piep.epub-queue", JSON.stringify(["101", "103", "108"]));
    // 製品の画面を撮る間、再描画で戻ってくるプレビュー用の帯を隠す。
    const hideBanner = () => {
      for (const alert of document.querySelectorAll<HTMLElement>("[class*='mantine-Alert-root']")) {
        if (alert.textContent?.includes("ブラウザプレビュー")) alert.style.display = "none";
      }
    };
    document.addEventListener("DOMContentLoaded", () => {
      hideBanner();
      new MutationObserver(hideBanner).observe(document.body, { childList: true, subtree: true });
    });
  });
  for (const [name, route, visibleText, themes] of shots) {
    if (!themes.includes(theme)) continue;
    await page.goto(route);
    await page.getByText(visibleText).first().waitFor({ state: "visible", timeout: 20_000 });
    await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
    await page.evaluate(async () => { await document.fonts.ready; });
    await page.waitForTimeout(600);
    await writeShot(page, `docs/screenshots/${name}-${theme}.png`);
  }
});

/**
 * Windows のウイルス検査や索引が撮影先を一時的に開いている場合だけ、一度やり直す。
 */
async function writeShot(page: Page, path: string) {
  try {
    await page.screenshot({ path });
  } catch (error) {
    if (!String(error).includes("UNKNOWN") && !String(error).includes("EBUSY")) throw error;
    await page.waitForTimeout(750);
    await page.screenshot({ path });
  }
}
