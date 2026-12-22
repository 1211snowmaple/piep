import { defineConfig, devices } from "@playwright/test";

const sizes = [
  { name: "900x600", width: 900, height: 600 },
  { name: "1200x800", width: 1200, height: 800 },
  { name: "1440x900", width: 1440, height: 900 },
] as const;
const themes = ["light", "dark"] as const;
const scales = [1, 1.5, 2] as const;

// CI は組んだ物を別のポートで配る。重いジョブは利用者の PC の実行役（snow-1・snow-2）で走るので、
// 開発中の piep（tauri dev は 1420 に固定）や、同じ PC のもう一つの実行役とぶつからないよう、
// 実行役の名前の番号からポートを決める。手元は開発サーバー（1420）をそのまま使い回す。
const runnerNumber = Number(/(\d+)$/.exec(process.env.RUNNER_NAME ?? "")?.[1] ?? 0) % 100;
const port = process.env.CI ? 1430 + runnerNumber : 1420;
const origin = `http://localhost:${port}`;

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./test-results/playwright",
  snapshotPathTemplate: "{testDir}/__screenshots__/{projectName}/{arg}{ext}",
  fullyParallel: true,
  // 2 コアの実行役で 200dpi のブラウザーを 4 つ起動すると、途中で閉じたり描画できなかったりした。
  workers: process.env.CI ? 2 : undefined,
  forbidOnly: Boolean(process.env.CI),
  // やり直して通った画面は、揺れたまま見逃される。一度で通らなければ原因を直す。
  retries: 0,
  // 棚を開いてから画面全体を比較する。2 コアの実行役の 200dpi では既定の 30 秒を超えることがあった。
  timeout: process.env.CI ? 90_000 : 30_000,
  reporter: process.env.CI ? [["github"], ["html", { outputFolder: "playwright-report", open: "never" }]] : "list",
  expect: {
    // 画面ごとの部品を配るサーバーも同じ実行役で動く。200dpi の描画と重なると 15 秒を超えることがあった。
    timeout: process.env.CI ? 45_000 : 15_000,
    toHaveScreenshot: {
      animations: "disabled",
      caret: "hide",
      // 許容差を 2.5% にすると、明るい詳細欄が消えても枠と文字の画素だけでは検出できなかった。
      maxDiffPixelRatio: 0.005,
    },
  },
  use: {
    ...devices["Desktop Chrome"],
    // Windows では Vite/Tauri が ::1 で待つことがあり、127.0.0.1 を指定すると画面の部品を読めない場合があった。
    baseURL: origin,
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
    // `use.reducedMotion` は Playwright の設定に無い。書いても黙って無視され、
    // **この指定はずっと効いていなかった**（型検査が e2e に届いていなかった
    // ので誰も気づかなかった）。正しい置き場所は `contextOptions`。
    contextOptions: { reducedMotion: "reduce" },
    trace: "retain-on-failure",
  },
  projects: sizes.flatMap((size) => themes.flatMap((colorScheme) => scales.map((deviceScaleFactor) => ({
    name: `${size.name}-${colorScheme}-${Math.round(deviceScaleFactor * 100)}dpi`,
    use: { viewport: { width: size.width, height: size.height }, colorScheme, deviceScaleFactor },
  })))),
  webServer: {
    // CI で開発サーバーを使うと、複数のブラウザーから同時に来る要求ごとに組み立てが走り、描画が間に合わなかった。
    // 手元では編集後の組み立てを省けるよう開発サーバーを使う。
    command: process.env.CI
      ? `npm run preview -- --host localhost --port ${port} --strictPort`
      : "npm run dev -- --host localhost",
    url: origin,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
