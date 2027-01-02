import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  // 見本の日付は「今日」から数える。日が変わるたびに画像の字と幅が変わらないよう、時計を止める。
  await page.clock.setFixedTime(new Date("2026-12-30T03:00:00Z"));
  await page.addInitScript(() => {
    localStorage.setItem("piep.nav-railed", "false");
    localStorage.setItem("piep.library-view", "gallery");
  });
  await page.goto("/#/library");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  await page.addStyleTag({ content: `
    *,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}
    /* 日本語の明朝体は Windows の環境ごとに違う。画像で配置を比べるときはアプリの既定書体に揃える。 */
    .reader-paper{--piep-reading-font:"Yu Gothic UI",sans-serif!important}
  ` });
  await page.evaluate(async () => { await document.fonts.ready; });
});

test("library shell remains stable without clipped horizontal content", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-02T03:00:00Z"));
  await page.reload();
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  const geometry = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    viewportWidth: document.documentElement.clientWidth,
    mainWidth: document.querySelector(".app-main")?.scrollWidth ?? 0,
    mainViewport: document.querySelector(".app-main")?.clientWidth ?? 0,
  }));
  expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth + 1);
  expect(geometry.mainWidth).toBeLessThanOrEqual(geometry.mainViewport + 1);
  await expect(page).toHaveScreenshot("library-shell.png", { fullPage: true });
});

test("home keeps its top row, reading row, and statistics inside the window", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-12-02T03:00:00Z"));
  await page.goto("/#/");
  await page.reload();
  await expect(page.getByRole("heading", { name: "読書中" })).toBeVisible();
  await expect(page.getByRole("button", { name: "状態：問題なし" })).toBeVisible();
  const geometry = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const cards = [...document.querySelectorAll(".continue-card")].map((card) => card.getBoundingClientRect()).filter((card) => card.width > 0);
    return {
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      topAligned: Math.abs(box(".quick-save__field").height - box(".home-status").height),
      readingRows: new Set(cards.map((card) => Math.round(card.top))).size,
      readingRight: Math.abs(cards[cards.length - 1].right - box(".home-status").right),
    };
  });
  expect(geometry.overflow).toBeLessThanOrEqual(1);
  expect(geometry.topAligned).toBeLessThanOrEqual(1);
  expect(geometry.readingRows).toBe(1);
  expect(geometry.readingRight).toBeLessThanOrEqual(1);
  await expect(page).toHaveScreenshot("home.png", { fullPage: true });
});

test("library controls stay put across tabs and conditions stay inside the search field", async ({ page }) => {
  const places = () => page.evaluate(() => {
    const list = document.querySelector(".library-results")!.getBoundingClientRect();
    return {
      controls: ["[aria-label='一覧の読み込み方']", ".library-toolbar__sort", ".library-view-row__last"].map((selector) => {
        const box = document.querySelector(selector)!.getBoundingClientRect();
        return [Math.round(box.left), Math.round(box.top), Math.round(box.width)];
      }),
      tabs: [...document.querySelectorAll(".library-view-row [role=tab]")].map((tab) => Math.round(tab.getBoundingClientRect().top)),
      list: Math.round(list.top),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  const before = await places();
  expect(new Set(before.tabs).size).toBe(1);
  for (const tab of ["people", "series", "collections"]) {
    await page.goto(`/#/library?tab=${tab}`);
    await expect(page.locator(".library-view-row [role=tab][aria-selected=true]")).toHaveText(/^(作者|シリーズ|コレクション)/);
    const after = await places();
    expect(after.controls).toEqual(before.controls);
    expect(after.list).toBe(before.list);
    expect(new Set(after.tabs).size).toBe(1);
  }
  // 条件が増えても欄は一段のまま。入り切らない分は「ほか」にまとめる。
  await page.goto("/#/library?source=pixiv&favorite=1&watch=watched&tag=創作&tag=青春&tag=短編&nottag=宇宙&minchars=1000&maxchars=90000&datefrom=2026-01-01");
  await expect(page.getByRole("group", { name: "適用中の条件" })).toBeVisible();
  const field = await page.evaluate(() => {
    const box = document.querySelector(".library-search")!.getBoundingClientRect();
    const input = document.querySelector(".library-search input")!.getBoundingClientRect();
    const tokens = [...document.querySelectorAll(".active-conditions > :not([hidden])")].map((token) => token.getBoundingClientRect());
    return { height: box.height, input: input.width, right: Math.max(...tokens.map((token) => token.right)) - input.left };
  });
  expect(field.height).toBeLessThanOrEqual(37);
  expect(field.input).toBeGreaterThanOrEqual(120);
  expect(field.right).toBeLessThanOrEqual(0);
  expect((await places()).list).toBe(before.list);
  await expect(page).toHaveScreenshot("library-conditions.png");
  const more = page.getByRole("button", { name: /^ほか\d+件の条件を見る$/ });
  await expect(more).toBeVisible();
  await more.click();
  const address = page.url();
  await page.getByRole("dialog").getByRole("button", { name: /を解除$/ }).first().click();
  await expect(page).not.toHaveURL(address);
});

test("library sort menu exposes both directions without leaving the viewport", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "900x600-light-100dpi",
    "The shortest desktop window is the limiting sort-menu geometry",
  );
  const sort = page.getByRole("combobox", { name: "並び順" });
  await sort.click();
  const listbox = page.getByRole("listbox");
  await expect(listbox.getByRole("option", { name: "保存日：古い順" })).toBeVisible();
  await expect(listbox.getByRole("option", { name: "添付数：少ない順" })).toBeAttached();
  await expect(listbox.getByRole("option", { name: "版番号：小さい順" })).toBeAttached();
  const geometry = await listbox.evaluate((element) => ({
    left: element.getBoundingClientRect().left,
    right: element.getBoundingClientRect().right,
    viewportWidth: document.documentElement.clientWidth,
  }));
  expect(geometry.left).toBeGreaterThanOrEqual(0);
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth);
  await expect(page).toHaveScreenshot("library-sort-options.png", { fullPage: true });
});

test("author and series lists expose the same complete ordering vocabulary", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "900x600-light-100dpi",
    "The shortest desktop window is the limiting grouped-sort geometry",
  );
  await page.goto("/#/library?tab=people");
  await expect(page.getByRole("tab", { name: /作者/ })).toHaveAttribute("aria-selected", "true");
  const sort = page.getByRole("combobox", { name: "並び順" });
  await sort.click();
  const listbox = page.getByRole("listbox");
  await expect(listbox.getByRole("option", { name: "作品数：少ない順" })).toBeVisible();
  await expect(listbox.getByRole("option", { name: "公開日：古い順" })).toBeAttached();
  await expect(listbox.getByRole("option", { name: "合計文字数：多い順" })).toBeAttached();
  await expect(listbox.getByRole("option", { name: "改稿回数：少ない順" })).toBeAttached();
  const geometry = await listbox.evaluate((element) => ({
    left: element.getBoundingClientRect().left,
    right: element.getBoundingClientRect().right,
    viewportWidth: document.documentElement.clientWidth,
  }));
  expect(geometry.left).toBeGreaterThanOrEqual(0);
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth);
  await expect(page).toHaveScreenshot("library-entity-sort-options.png", { fullPage: true });
});

test("phone settings navigation wraps without an inner horizontal scroller", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "900x600-light-100dpi",
    "The phone-width geometry check only needs one browser project",
  );
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/#/settings?section=library");
  await expect(page.getByRole("heading", { name: "保存とバックアップ" })).toBeVisible();
  const geometry = await page.evaluate(() => {
    const navigation = document.querySelector<HTMLElement>(".settings-nav");
    const main = document.querySelector<HTMLElement>(".app-main");
    return {
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      mainWidth: main?.scrollWidth ?? 0,
      mainViewport: main?.clientWidth ?? 0,
      navigationWidth: navigation?.scrollWidth ?? 0,
      navigationViewport: navigation?.clientWidth ?? 0,
    };
  });
  expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth + 1);
  expect(geometry.mainWidth).toBeLessThanOrEqual(geometry.mainViewport + 1);
  expect(geometry.navigationWidth).toBeLessThanOrEqual(geometry.navigationViewport + 1);
});

test("phone collection list keeps metadata and actions inside each row", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "900x600-light-100dpi",
    "The phone-width collection geometry check only needs one browser project",
  );
  await page.setViewportSize({ width: 360, height: 800 });
  await page.evaluate(() => localStorage.setItem("piep.library-view", "compact"));
  await page.goto("/#/collections/demo-long");
  await expect(page.locator(".collection-member").first()).toBeVisible();
  const geometry = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    viewportWidth: document.documentElement.clientWidth,
    mainWidth: document.querySelector(".app-main")?.scrollWidth ?? 0,
    mainViewport: document.querySelector(".app-main")?.clientWidth ?? 0,
    rowsContained: [...document.querySelectorAll<HTMLElement>(".collection-member")].every((row) => {
      const actions = row.querySelector<HTMLElement>(".work-row__actions");
      if (!actions) return true;
      const rowRect = row.getBoundingClientRect();
      const actionRect = actions.getBoundingClientRect();
      return actionRect.left >= rowRect.left - 1 && actionRect.right <= rowRect.right + 1;
    }),
  }));
  expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth + 1);
  expect(geometry.mainWidth).toBeLessThanOrEqual(geometry.mainViewport + 1);
  expect(geometry.rowsContained).toBe(true);
});

test("a long excerpt yields the width needed by the author name in a work row", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "900x600-light-100dpi");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByLabel("リスト表示").click();
  const row = page.locator(".work-row").filter({ has: page.locator(".work-row__excerpt") }).first();
  await expect(row).toBeVisible();
  const byline = await row.evaluate((element) => {
    const name = element.querySelector<HTMLElement>(".work-card__author .identity-name")!;
    const excerpt = element.querySelector<HTMLElement>(".work-row__excerpt")!;
    const provider = element.querySelector<HTMLElement>(".work-row__provider")!;
    name.textContent = "もりぞー";
    excerpt.textContent = "長いあらすじを表示します。".repeat(40);
    return {
      nameHeight: name.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(getComputedStyle(name).lineHeight),
      providerFollowsName: provider.getBoundingClientRect().left > name.getBoundingClientRect().right,
      excerptClipped: excerpt.scrollWidth > excerpt.clientWidth,
    };
  });
  expect(byline.nameHeight).toBeLessThanOrEqual(byline.lineHeight + 1);
  expect(byline.providerFollowsName).toBe(true);
  expect(byline.excerptClipped).toBe(true);
});

test("settings-diagnostics shows the shelf diagnostics", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "サイズと配色ごとに撮影し、DPI の違いはライブラリで確認する");
  await page.goto("/#/settings?section=diagnostics");
  const heading = page.getByRole("heading", { name: "診断とメンテナンス" });
  await expect(heading).toBeVisible();
  await expect(page.getByRole("heading", { name: "使用状況" })).toBeVisible();
  await expect(page.getByRole("button", { name: /残り.*件を再取得/ })).toBeDisabled();
  await expect(page.getByRole("button", { name: "原寸の画像に置き換える" })).toBeDisabled();
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
  const main = page.locator("main");
  const width = await main.evaluate((element) => element.clientWidth);
  await page.getByRole("button", { name: "再確認" }).click();
  await expect(page.getByRole("button", { name: "再確認" })).toBeEnabled();
  expect(await main.evaluate((element) => element.scrollWidth)).toBe(width);
  // 狭い画面でも設定の目次に隠れず、診断の中身が写る位置から撮る。
  await heading.evaluate((element) => {
    element.style.scrollMarginTop = "calc(var(--app-shell-header-height) + 16px)";
    element.scrollIntoView({ block: "start", behavior: "instant" });
  });
  await expect(heading).toBeInViewport({ ratio: 1 });
  await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot("settings-diagnostics.png", { fullPage: true });
});

test("reader keeps a stable layout", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "読み手の基準は各幅と明暗の 100dpi で確認する");
  // 見本の公開日は今日を基準に決まるため、同じ日付で画面を比べる。
  await page.clock.setFixedTime(new Date("2026-11-25T03:00:00Z"));
  await page.goto("/#/reader/101");
  await page.reload();
  await expect(page.locator("main").getByText("雨上がりの図書室で", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("雨音が止んだのは、図書室の時計が午後五時を指す少し前だった。", { exact: true })).toBeVisible();
  await page.addStyleTag({ content: `
    *,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}
    .reader-paper{--piep-reading-font:"Yu Gothic UI",sans-serif!important}
  ` });
  await expect(page).toHaveScreenshot("reader.png", { fullPage: true });
});

test("work detail keeps a stable layout", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "作品詳細の基準は各幅と明暗の 100dpi で確認する");
  await page.clock.setFixedTime(new Date("2026-11-25T03:00:00Z"));
  await page.goto("/#/works/101");
  await page.reload();
  await expect(page.getByRole("heading", { name: "雨上がりの図書室で" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "保存データ" })).toBeVisible();
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
  await expect(page).toHaveScreenshot("work.png", { fullPage: true });
});

test("EPUB template studio keeps a stable layout", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "テンプレートの基準は各幅と明暗の 100dpi で確認する");
  await page.goto("/#/epub/templates");
  await expect(page.getByRole("heading", { name: "テンプレートスタジオ" })).toBeVisible();
  const picker = page.getByRole("combobox", { name: "プレビューに使う作品" });
  await expect(picker).toBeEnabled();
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
  await expect(page).toHaveScreenshot("epub-templates.png", { fullPage: true });
  if (testInfo.project.name === "900x600-light-100dpi") {
    await picker.click();
    await picker.fill("雨上がり");
    await page.getByRole("option", { name: "雨上がりの図書室で" }).click();
    await expect(page.frameLocator('iframe[title="作品情報のプレビュー"]').getByText("雨上がりの図書室で", { exact: true })).toBeVisible();
  }
});

test("web save keeps a stable layout and reads sample candidates", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "保存画面の基準は各幅と明暗の 100dpi で確認する");
  await page.goto("/#/save/pixiv");
  await expect(page.getByRole("heading", { name: "pixivから保存" })).toBeVisible();
  const sample = page.getByRole("button", { name: "見本のページを開く" });
  await expect(sample).toBeVisible();
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
  await expect(page).toHaveScreenshot("save.png", { fullPage: true });
  if (testInfo.project.name === "900x600-light-100dpi") {
    await sample.click();
    await page.getByRole("button", { name: "候補を取得", exact: true }).click();
    await expect(page.getByText("雨上がりの図書室で", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "1作品を保存" })).toBeDisabled();
  }
});

test("update checks and operation history keep a stable layout", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "更新と履歴の基準は各幅と明暗の 100dpi で確認する");
  await page.clock.setFixedTime(new Date("2026-08-02T03:05:00Z"));
  await page.goto("/#/updates");
  await expect(page.getByText("星を編む人 第十三話", { exact: true })).toBeVisible();
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
  await expect(page).toHaveScreenshot("updates.png", { fullPage: true });
  await page.goto("/#/operations");
  await expect(page.getByRole("heading", { name: "処理状況" })).toBeVisible();
  const logs = page.getByRole("button", { name: "新作・改稿の確認の記録を見る" });
  await expect(logs).toBeVisible();
  await expect(page).toHaveScreenshot("operations.png", { fullPage: true });
  if (testInfo.project.name === "900x600-light-100dpi") {
    await logs.click();
    await expect(page.getByText("43件の更新対象を確認しました", { exact: true })).toBeVisible();
  }
});

test("reading typography follows the same preference in all body views", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "900x600-light-100dpi", "共通の書体設定は一つの画面幅で確認する");
  await page.evaluate(() => localStorage.setItem("piep.reader-settings", JSON.stringify({ font: "ud-serif" })));
  await page.goto("/#/reader/101");
  // スクリーンショット用に注入した書体の固定を外し、通常の設定でページを描く。
  await page.reload();
  await expect(page.locator(".reader-content")).toHaveCSS("font-family", /BIZ UDMincho/);
  await page.goto("/#/works/101?tab=content");
  await expect(page.locator(".content-preview")).toHaveCSS("font-family", /BIZ UDMincho/);
  await page.goto("/#/editor/101");
  await expect(page.locator(".editor-preview-document")).toHaveCSS("font-family", /BIZ UDMincho/);
});

test("server settings show the common registration screen", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "サーバー設定の基準は各幅と明暗の 100dpi で確認する");
  await page.goto("/#/settings?section=server");
  await expect(page.getByRole("region", { name: "サーバーに接続" })).toBeVisible();
  const registration = page.getByRole("textbox", { name: "管理者用の登録文字列" });
  await expect(registration).toBeDisabled();
  // 狭い画面では設定の目次より下にある。利用者と同じキー操作で起動時の位置復元を止める。
  if (testInfo.project.name.startsWith("900x600-")) await page.keyboard.press("PageDown");
  await registration.scrollIntoViewIfNeeded();
  await expect(registration).toBeInViewport();
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
  await expect(page).toHaveScreenshot("settings-server.png", { fullPage: true });
});

test("the collection picker keeps search results and controls reachable in a short window", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "900x600-light-100dpi");
  await page.getByRole("button", { name: "複数選択", exact: true }).click();
  await page.locator(".work-card[data-selection-mode]").first().click();
  await page.getByRole("region", { name: "複数選択の操作" }).getByRole("button", { name: "コレクション", exact: true }).click();
  const picker = page.getByRole("dialog");
  await picker.getByRole("textbox", { name: "コレクションを検索" }).fill("秘密の図書室");
  const match = picker.getByText("星の航路と秘密の図書室をめぐる長い連載の関連作品", { exact: true });
  await expect(match).toBeVisible();
  await match.click();
  await expect(picker.getByRole("button", { name: "キャンセル" })).toBeInViewport();
});

test("people, series and collections fold into rows without clipping their facts", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("light-100dpi"));
  await page.addInitScript(() => localStorage.setItem("piep.library-view", "compact"));
  for (const tab of ["people", "series", "collections"]) {
    await page.goto(`/#/library?tab=${tab}`);
    await page.reload();
    const rows = page.locator(".work-row:is(.entity-card, .collection-card)");
    await expect(rows.first()).toBeVisible();
    const heights = await rows.evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().height)));
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);
    const clipped = await rows.locator(".work-row__facts > *, .mantine-Badge-label")
      .evaluateAll((items) => items.filter((item) => item.scrollWidth > item.clientWidth + 1 && getComputedStyle(item).display !== "inline").length);
    expect(clipped).toBe(0);
  }
});

test("critical workspaces keep a stable layout", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "Route matrix runs once per size/theme; DPI scaling is covered by the library shell matrix");
  const routes = [
    ["library-collections", "/#/library?tab=collections", "作成"],
    ["library-people", "/#/library?tab=people", "青葉しおり"],
    ["library-series", "/#/library?tab=series", "星を編む人"],
    ["settings-library", "/#/settings?section=library", "保存とバックアップ"],
    ["settings-assist", "/#/settings?section=assist", "AI機能"],
    ["settings-advanced", "/#/settings?section=advanced", "取得元との通信"],
    ["epub", "/#/epub", "EPUBキュー"],
  ] as const;
  for (const [name, route, visibleText] of routes) {
    await page.goto(route);
    await expect(page.locator("main").getByText(visibleText, { exact: true }).first()).toBeVisible();
    await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
    await expect(page).toHaveScreenshot(`${name}.png`, { fullPage: true });
  }
});

test("AI beta disclosure stays visible in settings and the launcher", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "The disclosure runs once per size/theme");
  await page.goto("/#/settings?section=assist");
  const beta = page.locator(".settings-content").getByText("β", { exact: true });
  await expect(beta).toBeVisible();
  await expect(beta).toHaveCSS("text-transform", "none");
  await expect(page.getByText(/AI機能と意味検索はβ版で/)).toBeVisible();
  await expect(page.locator(".settings-nav").getByText("β", { exact: true })).toHaveCount(2);
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
  await page.evaluate(async () => { await document.fonts.ready; });
  await expect(page).toHaveScreenshot("settings-assist.png", { fullPage: true });

  await page.getByRole("button", { name: "この画面で使えるAI機能" }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByText("β", { exact: true })).toHaveCSS("text-transform", "none");
  await menu.getByRole("menuitem", { name: "AIと意味検索の設定（β）" }).click();
  await expect(beta).toBeVisible();

  await page.goto("/#/settings?section=server");
  await expect(page.getByRole("heading", { name: "サーバーでできること" })).toBeVisible();
  await expect(beta).toHaveCSS("text-transform", "none");
});

test("collapsed save rail keeps its status and primary actions visible", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "900x600-light-100dpi",
    "The narrowest window is the limiting geometry for the collapsed rail",
  );
  await page.goto("/#/save/pixiv");
  await expect(page.getByRole("heading", { name: "pixivから保存" })).toBeVisible();
  await page.getByRole("button", { name: "保存候補をたたむ" }).click();

  const rail = page.locator(".candidate-pane");
  await expect(page.getByRole("button", { name: "保存候補を開く" })).toBeVisible();
  await expect(page.getByRole("status", { name: "保存候補はまだありません" })).toBeVisible();
  await expect(page.getByRole("button", { name: "ライブラリを開く" })).toBeVisible();
  // 閉じた候補列には印と数字だけを出す。WebView の下へはみ出しやすい説明を置かない。
  for (const caption of ["開く", "取得", "選択", "保存", "ライブラリ"]) {

    await expect(rail.getByText(caption, { exact: true })).toHaveCount(0);
  }
  await page.getByRole("button", { name: "保存候補を開く" }).hover();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  const geometry = await rail.evaluate((element) => ({
    width: element.clientWidth,
    scrollWidth: element.scrollWidth,
    height: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
  expect(geometry.scrollHeight).toBeLessThanOrEqual(geometry.height);
  await expect(rail).toHaveScreenshot("save-candidate-rail.png");
});

test("detail filters open as a search spotlight and keep author names readable", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "900x600-light-100dpi",
    "The shortest desktop window is the limiting spotlight geometry",
  );
  await page.goto("/#/library");
  await page.getByRole("button", { name: "絞り込み" }).click();
  const spotlight = page.getByRole("dialog", { name: "詳細フィルター" });
  await expect(spotlight).toBeVisible();
  await expect(spotlight.getByRole("textbox", { name: "条件を検索" })).toBeFocused();
  await expect(spotlight.getByRole("button", { name: "適用" })).toBeVisible();
  await expect(spotlight.getByRole("tab", { name: /^保存状態/ })).toHaveAttribute("aria-selected", "true");
  await spotlight.getByRole("tab", { name: /^作者/ }).click();
  const longAuthor = spotlight.getByRole("button", { name: /架空の創作者＠制作中を含める作者へ追加/ });
  await expect(longAuthor).toBeVisible();
  const longAuthorCard = spotlight.locator(".filter-spotlight__quick-option").filter({ hasText: "架空の創作者＠制作中" });
  await expect(longAuthorCard.getByText("架空の創作者＠制作中")).toBeVisible();

  const defaultGeometry = await spotlight.evaluate((element) => ({
    width: element.clientWidth,
    scrollWidth: element.scrollWidth,
    height: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(defaultGeometry.scrollWidth).toBeLessThanOrEqual(defaultGeometry.width);
  expect(defaultGeometry.scrollHeight).toBeLessThanOrEqual(defaultGeometry.height);
  await expect(spotlight).toHaveScreenshot("library-filter-spotlight.png");

  await spotlight.getByRole("tab", { name: /^保存状態/ }).click();
  await expect(spotlight.getByRole("group", { name: "検索する版" })).toBeVisible();
  await expect(spotlight.getByRole("group", { name: "改稿状態" })).toBeVisible();
  const statusGeometry = await spotlight.evaluate((element) => ({
    width: element.clientWidth,
    scrollWidth: element.scrollWidth,
    height: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(statusGeometry.scrollWidth).toBeLessThanOrEqual(statusGeometry.width);
  expect(statusGeometry.scrollHeight).toBeLessThanOrEqual(statusGeometry.height);
  await expect(spotlight).toHaveScreenshot("library-filter-status.png");

  await spotlight.getByRole("tab", { name: /^内容・ファイル/ }).click();
  await expect(spotlight.getByRole("textbox", { name: "最小添付数" })).toBeVisible();
  await expect(spotlight.getByRole("textbox", { name: "最小容量" })).toBeVisible();
  await expect(spotlight.getByRole("button", { name: "適用" })).toBeVisible();
  const contentGeometry = await spotlight.evaluate((element) => ({
    width: element.clientWidth,
    scrollWidth: element.scrollWidth,
    height: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(contentGeometry.scrollWidth).toBeLessThanOrEqual(contentGeometry.width);
  expect(contentGeometry.scrollHeight).toBeLessThanOrEqual(contentGeometry.height);
  await expect(spotlight).toHaveScreenshot("library-filter-content.png");

  await spotlight.getByRole("textbox", { name: "条件を検索" }).fill("青葉");
  const authorOption = page.getByRole("option").filter({ hasText: "青葉しおり" }).first();
  await expect(authorOption).toBeVisible();
  await expect(authorOption.getByLabel("pixiv")).toBeVisible();
  await expect(authorOption.getByLabel("FANBOX")).toBeVisible();
  const authorNameStyle = await authorOption.getByText("青葉しおり").evaluate((element) => ({
    whiteSpace: getComputedStyle(element).whiteSpace,
    overflow: getComputedStyle(element).overflow,
  }));
  expect(authorNameStyle).toEqual({ whiteSpace: "normal", overflow: "visible" });

  // シリーズの条件は専用の先頭区画に置き、作品の絞り込みと同じ枠の大きさを保つ。
  await page.keyboard.press("Escape");
  await spotlight.getByRole("button", { name: "閉じる" }).click();
  await expect(spotlight).toBeHidden();
  await page.goto("/#/library?tab=series");
  await page.getByRole("button", { name: "絞り込み" }).click();
  const seriesSpotlight = page.getByRole("dialog", { name: "詳細フィルター" });
  await expect(seriesSpotlight.getByRole("tab", { name: /^シリーズ一覧/ })).toHaveAttribute("aria-selected", "true");
  await expect(seriesSpotlight.getByRole("textbox", { name: "作品数の下限" })).toBeVisible();
  await expect(seriesSpotlight.getByRole("group", { name: "連載の状態" })).toBeVisible();
  const seriesGeometry = await seriesSpotlight.evaluate((element) => ({
    height: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(seriesGeometry.scrollHeight).toBeLessThanOrEqual(seriesGeometry.height);
});

/**
 * 本文に貼られたリンクカードと、その提供元の印。
 *
 * 画面まるごとの見張りは、読書画面では**窓に見えているぶんしか**写らない
 * （本文は内側の器で送るため）。カードは本文の末尾に来るので、そこまで送って
 * から撮る。2文字の印（Sk・Ci・Yt…）が枠と重なって潰れていたのに、どの基準
 * 画像にもカードが一枚も無かったため、誰にも見えていなかった。
 */
test("link cards in the body keep their service marks inside the frame", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "Card layout runs once per size/theme; DPI scaling is covered by the library shell matrix");
  // 本文が窓より高いと、撮る範囲が読み終わりの欄の長さで変わり、札が切れる。
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 1000 });
  await page.goto("/#/reader/101");
  const cards = page.locator(".reader-content .novel-link-card");
  await expect(cards.first()).toBeAttached();
  await page.locator(".reader-scroll [data-scrollarea-viewport]").evaluate((viewport) => {
    viewport.scrollTop = viewport.scrollHeight;
  });
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toHaveCSS("font-family",await page.locator("body").evaluate(node=>getComputedStyle(node).fontFamily));
  await expect(cards.first().locator(".link-card-arrow")).toHaveCSS("font-family",await cards.first().evaluate(node=>getComputedStyle(node).fontFamily));
  await expect(page.locator(".reader-content")).toHaveScreenshot("reader-link-cards.png");
});

test("collection detail keeps a stable layout", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "コレクションの基準は各幅と明暗の 100dpi で確認する");
  // 見本の日付は初回読み込みで決まるので、時計を固定した環境で読み直す。
  await page.clock.setFixedTime(new Date("2026-11-25T03:00:00Z"));
  await page.goto("/#/collections/demo-long");
  await page.reload();
  await expect(page.locator("main").getByText("星の航路と秘密の図書室をめぐる長い連載の関連作品", { exact: true }).first()).toBeVisible();
  await expect(page.locator(".collection-member").first()).toBeVisible();
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
  await expect(page).toHaveScreenshot("collection.png", { fullPage: true });
});

test("collection list view keeps covers, order controls, and actions aligned", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("100dpi"), "List layout runs once per size/theme; DPI scaling is covered by the library shell matrix");
  await page.clock.setFixedTime(new Date("2026-11-25T03:00:00Z"));
  await page.reload();
  // 再読み込みの初期スクリプトが設定した見方を、同じ文書内で上書きする。
  await page.evaluate(() => localStorage.setItem("piep.library-view", "compact"));
  await page.goto("/#/collections/demo-long");
  await expect(page.locator("main").getByText("星の航路と秘密の図書室をめぐる長い連載の関連作品", { exact: true }).first()).toBeVisible();
  await expect(page.locator(".collection-member").first()).toBeVisible();
  await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });
  await expect(page).toHaveScreenshot("collection-list.png", { fullPage: true });
});

/** pixiv の表紙と同じ形（240x338）の、読み込みを挟む絵。 */
const COVER_SHAPED_LIKE_PIXIV = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAPAAAAFSCAIAAABDlMWUAAACp0lEQVR42u3WMQ3AIBRFUSD4qAAEECZcIaJKKqNrXVVA1y7AOSPjy80P8ehXgFUkEyBoEDQIGgTNvvL36TnNwhzqcKHx5QBBg6BB0CBoBA2CBkGDoEHQCBoEDYIGQSNoEDQIGgQNgkbQIGgQNAgaBI2gQdAgaBA0CBpBg6BB0CBoEDSCBkGDoEHQIGgEDYIGQYOgQdAIGgQNggZBI2gTIGgQNAgaBI2gQdAgaBA0CBpBg6BB0CBoEDSCBkGDoEHQIGgEDYIGQYOgQdAIGgQNggZBg6ARNAgaBA2CBkEjaBA0CBoEjaBB0CBoEDQIGkGDoEHQIGgQNIIGQYOgQdAgaAQNggZBg6BB0AgaBA2CBkGDoBE0CBoEDYIGQSNoEDQIGgQNgkbQIGgQNAgaQYOgQdAgaBA0ggZBg6BB0CBoBA2CBkGDoEHQCBoEDYIGQYOgETQIGgQNggZBI2gQNAgaBA2CRtAgaBA0CBpBg6BB0CBoEDSCBkGDoEHQIGgEDYIGQYOgQdAIGgQNggZBg6ARNAgaBA2CBkEjaBA0CBoEDYJG0CBoEDQIGgSNoEHQIGgQNIIGQYOgQdAgaAQNggZBg6BB0AgaBA2CBkGDoBE0CBoEDYIGQSNoEDQIGgQNgkbQIGgQNAgaBI2gQdAgaBA0ggZBg6BB0CBoBA2CBkGDoEHQCBoEDYIGQYOgETQIGgQNggZBI2gQNAgaBA2CRtAgaBA0CBoEjaBB0CBoEDQIGkGDoEHQIGgEDYIGQYOgQdAIGgQNggZBg6ARNAgaBA2CBkEjaBA0CBoEDYJG0CBoEDQIGgSNoEHQIGgQNAgaQYOgQdAgaARtAgQNggZBg6ARNCwh3q1YARcaBA2CBkEjaBA0CBoEDYJG0CBoEDQIGgSNoEHQIGj4zwvYRAbPx8pufgAAAABJRU5ErkJggg==";

/**
 * 表紙は、どの枠でも**全部**見えていなければならない。
 *
 * `.work-cover__image` は `width/height: 100%` と `object-fit: contain` を
 * 指定していたが、grid の行が内容で決まる場面では割合の高さが auto に落ちる。
 * 落ちると画像は幅なりの実寸に伸び、枠の `overflow: hidden` が**下を切る**。
 * リストの表紙が実際にそうなっていた（枠 92x123 に対して絵の箱が 90x127）。
 *
 * 見た目の突き合わせでは気づけない - 切れた状態で基準を撮ってしまえば、以後
 * それが正解になる。**数で確かめる。**
 */
test("every cover fits inside its frame instead of spilling out of it", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "1440x900-light-100dpi",
    "The geometry is the same at every scale; one project is enough",
  );
  for (const [view, route] of [
    ["gallery", "/#/library"],
    ["compact", "/#/library"],
  ] as const) {
    // `beforeEach` の初期化スクリプトは**毎回の遷移で走る**。あとから
    // `evaluate` で書いても、次の `goto` で書き戻される。後ろに積む。
    await page.addInitScript((mode) => localStorage.setItem("piep.library-view", JSON.stringify(mode)), view);
    await page.goto(route);
    await page.waitForSelector("img.work-cover__image");
    // 差し替えの表紙は寸法の分かる SVG なので、**読み込みを待たずに枠が決まる**。
    // 実際の表紙は JPEG で、寸法が分かるのは読み終えたあと。その順番でしか
    // 出ない不具合なので、ここで本物と同じ形（pixiv の 240x338）の絵に
    // 差し替えて測る。要素は作り直さない - React が置いたものをそのまま使う。
    await page.evaluate((src) => {
      for (const image of document.querySelectorAll("img.work-cover__image")) {
        (image as HTMLImageElement).src = src;
      }
    }, COVER_SHAPED_LIKE_PIXIV);
    await page.waitForFunction(() =>
      [...document.querySelectorAll("img.work-cover__image")].every((image) => (image as HTMLImageElement).naturalWidth === 240),
    );
    const result = await page.evaluate(() => {
      const images = [...document.querySelectorAll("img.work-cover__image")].filter(
        (image) => (image as HTMLImageElement).naturalWidth > 0,
      );
      const spills = images.flatMap((image) => {
        const frame = image.parentElement;
        if (!frame) return [];
        const f = frame.getBoundingClientRect();
        const b = image.getBoundingClientRect();
        // 半端な画素の丸めは許す。溢れは1画素より大きく出る。
        if (b.width <= f.width + 1 && b.height <= f.height + 1) return [];
        return [{ frame: `${f.width.toFixed(1)}x${f.height.toFixed(1)}`, image: `${b.width.toFixed(1)}x${b.height.toFixed(1)}` }];
      });
      return { checked: images.length, spills };
    });
    // 0件を「合格」にしない。見ていないだけかもしれない。
    expect(result.checked, `${view} に測れる表紙が無い`).toBeGreaterThan(0);
    expect(result.spills, `${view} で表紙が枠からはみ出している`).toEqual([]);
  }
});

test("hidden library shortcuts remain available from the library", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "900x600-light-100dpi", "The complete preference flow runs once");
  await page.goto("/#/settings?section=appearance");
  await page.getByRole("checkbox", { name: "読書中", exact: true }).uncheck();
  await expect(page.locator("#app-navigation").getByText("読書中", { exact: true })).toHaveCount(0);
  await expect(page.locator("#app-navigation").getByText("すべて", { exact: true })).toBeVisible();
  await page.goto("/#/library");
  await page.getByRole("button", { name: "ライブラリの表示対象", exact: true }).click();
  await page.getByRole("menuitem", { name: "読書中", exact: true }).click();
  await expect(page).toHaveURL(/#\/library\?shelf=reading/);
  await expect(page.locator("#app-navigation").getByText("読書中", { exact: true })).toHaveCount(0);
});

test("update toolbar stays on one row at every window size", async ({ page }) => {
  await page.goto("/#/updates");
  const row = page.locator(".updates-toolbar__row");
  await expect(row).toBeVisible();
  const box = await row.boundingBox();
  expect(box?.height).toBeLessThanOrEqual(40);
  const overflow = await row.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test("every scroller keeps its width when a scrollbar appears", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "1200x800-light-100dpi", "Layout rule, checked once");
  for (const route of ["/#/updates", "/#/library", "/#/settings", "/#/operations", "/#/"]) {
    await page.goto(route);
    await expect(page.locator(".page").first()).toBeVisible();
    const report = await page.evaluate(async () => {
      const main = document.querySelector<HTMLElement>(".app-main")!;
      const content = main.querySelector<HTMLElement>(".page")!;
      const before = content.getBoundingClientRect().width;
      const spacer = document.createElement("div");
      spacer.style.height = "4000px";
      main.append(spacer);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const after = content.getBoundingClientRect().width;
      spacer.remove();
      const unstable = [...document.querySelectorAll<HTMLElement>("*")].filter((element) => {
        const style = getComputedStyle(element);
        return /auto|scroll/.test(style.overflowY) && style.scrollbarWidth !== "none" && !style.scrollbarGutter.includes("stable");
      }).map((element) => element.className || element.tagName);
      return { before, after, unstable };
    });
    expect(report.after, route).toBe(report.before);
    expect(report.unstable, route).toEqual([]);
  }
});

test("update candidate source links open the in-app browser", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "900x600-light-100dpi", "The source navigation flow runs once");
  await page.goto("/#/updates");
  await page.getByRole("button", { name: /の取得元を開く$/ }).first().click();
  await expect(page).toHaveURL(/#\/save\/pixiv\?url=/);
  await expect(page.getByRole("heading", { name: "pixivから保存", exact: true })).toBeVisible();
  const source = await page.evaluate(() => new URLSearchParams(location.hash.split("?")[1]).get("url"));
  expect(source).toBe("https://www.pixiv.net/novel/show.php?id=12001");
});

test("detail headers keep long names and many marks clear of their actions", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "900x600-light-100dpi", "Layout rule, checked once at the narrowest window");
  const longJapanese = "季節の栞 〜 四季をめぐる連作短編集・完全版（書き下ろし番外編と作者によるあとがき、未収録の掌編をすべて収録した決定版シリーズ）とその後の物語".repeat(2);
  const longLatin = "AnUnbrokenSeriesNameWithNoSpacesAnywhereInItBecauseSomeAuthorsReallyWriteThingsLikeThisInTheirTitleFieldOnPixivOrFanbox";

  await page.goto("/#/works/101");
  await expect(page.locator(".work-hero__title")).toBeVisible();
  const work = await page.evaluate(([title, series]) => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    document.querySelector(".work-hero__title")!.textContent = title;
    const link = document.querySelector<HTMLElement>(".work-hero__series-link")!;
    link.textContent = series;
    const marks = document.querySelector(".work-hero__marks")!;
    for (const text of ["編集版", "未反映の下書き", "もう一つの長めの印"]) {
      const copy = marks.lastElementChild!.cloneNode(true) as HTMLElement;
      (copy.querySelector(".mantine-Badge-label") ?? copy).textContent = text;
      marks.appendChild(copy);
    }
    return {
      marksRight: box(".work-hero__marks").right,
      utilityLeft: box(".work-hero__utility").left,
      utilityOffset: Math.abs(box(".work-hero__utility").top - box(".work-hero__lead").top),
      utilityGap: box(".work-hero__copy").right - box(".work-hero__utility").right,
      titleBottom: box(".work-hero__title").bottom,
      marksTop: box(".work-hero__marks").top,
      marksBottom: box(".work-hero__marks").bottom,
      actionsTop: box(".work-hero__actionbar").top,
      seriesOverflow: link.scrollWidth - link.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - innerWidth,
    };
  }, [longJapanese, longLatin]);
  expect(work.marksRight).toBeLessThanOrEqual(work.utilityLeft);
  // 取得元への操作は、題がどれだけ長くても右上の角から動かない。
  expect(work.utilityOffset).toBeLessThanOrEqual(1);
  expect(Math.abs(work.utilityGap)).toBeLessThanOrEqual(1);
  expect(work.marksTop).toBeGreaterThanOrEqual(work.titleBottom);
  expect(work.actionsTop).toBeGreaterThanOrEqual(work.marksBottom);
  expect(work.seriesOverflow).toBeLessThanOrEqual(0);
  expect(work.pageOverflow).toBeLessThanOrEqual(0);

  for (const route of ["/#/series/pixiv/220041", "/#/people/pixiv/8001234"]) {
    await page.goto(route);
    await expect(page.locator(".detail-hero__title")).toBeVisible();
    await expect(page.getByRole("link", { name: "雨上がりの図書室でを開く" })).toBeVisible();
    await expect(page.getByRole("link", { name: "灯台守の休日を開く" })).toHaveCount(0);
    const entity = await page.evaluate((title) => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      document.querySelector(".detail-hero__title")!.textContent = title;
      return {
        leadRight: box(".detail-hero .work-hero__lead").right,
        utilityLeft: box(".detail-hero .work-hero__utility").left,
        utilityOffset: Math.abs(box(".detail-hero .work-hero__utility").top - box(".detail-hero .work-hero__lead").top),
        utilityGap: box(".detail-hero .work-hero__copy").right - box(".detail-hero .work-hero__utility").right,
        leadBottom: box(".detail-hero .work-hero__lead").bottom,
        actionsTop: box(".detail-hero .work-hero__actionbar").top,
        pageOverflow: document.documentElement.scrollWidth - innerWidth,
      };
    }, longJapanese);
    expect(entity.leadRight).toBeLessThanOrEqual(entity.utilityLeft);
    expect(entity.utilityOffset).toBeLessThanOrEqual(1);
    expect(Math.abs(entity.utilityGap)).toBeLessThanOrEqual(1);
    expect(entity.actionsTop).toBeGreaterThanOrEqual(entity.leadBottom);
    expect(entity.pageOverflow).toBeLessThanOrEqual(0);
  }
});

test("author and series pages keep their tools on one row and their first works in view", async ({ page }) => {
  for (const [route, name] of [["/#/people/pixiv/8001234", "person-page"], ["/#/series/pixiv/220041", "series-page"]]) {
    await page.goto(route);
    await expect(page.getByRole("link", { name: "雨上がりの図書室でを開く" })).toBeVisible();
    const row = () => page.evaluate(() => {
      const box = document.querySelector(".entity-view-row")!.getBoundingClientRect();
      const tools = [...document.querySelectorAll(".entity-view-row .library-view-row__controls, .entity-view-row .library-toolbar__sort, .entity-view-row .library-view-row__select")].map((tool) => tool.getBoundingClientRect());
      return {
        inside: tools.every((tool) => tool.right <= box.right + 1 && tool.bottom <= box.bottom + 1),
        sort: Math.round(tools[1].left),
        height: Math.round(box.height),
        firstWork: document.querySelector(".work-card")!.getBoundingClientRect().top,
      };
    });
    const works = await row();
    expect(works.inside).toBe(true);
    expect(works.firstWork).toBeLessThan(page.viewportSize()!.height);
    await expect(page).toHaveScreenshot(`${name}.png`);
    // タブを移っても、道具の段の高さと並び順の場所は変わらない。
    await page.getByRole("tab", { name: /^コレクション/ }).click();
    await expect(page.locator(".collection-card").first()).toBeVisible();
    const moved = await page.evaluate(() => ({
      sort: Math.round(document.querySelector(".entity-view-row .library-toolbar__sort")!.getBoundingClientRect().left),
      height: Math.round(document.querySelector(".entity-view-row")!.getBoundingClientRect().height),
    }));
    expect(moved).toEqual({ sort: works.sort, height: works.height });
  }
});
