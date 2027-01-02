import { expect, test, type Page } from "@playwright/test";
import { detailAudit } from "../shared/testing/detailAudit.mjs";
import { layoutAudit } from "../shared/testing/layoutAudit.mjs";
import { enlargeText, servePhone, type PhoneState } from "./phoneFixture";

/**
 * 携帯の画面を、小さな携帯からタブレットまで、縦と横で崩れないか数える。
 * 組んだ画面を偽のサーバーにつなぐので、携帯も本物のサーバーも要らない。
 */
const SHAPES = [
  { width: 320, height: 568 }, { width: 360, height: 740 }, { width: 412, height: 915 },
  { width: 568, height: 320 }, { width: 740, height: 360 }, { width: 915, height: 412 },
  { width: 600, height: 960 }, { width: 720, height: 780 }, { width: 800, height: 1280 },
  { width: 1024, height: 768 }, { width: 1280, height: 800 },
] as const;

type Show = (page: Page) => Promise<void>;
const press = (page: Page, name: string | RegExp, exact = false) => page.getByRole("button", { name, exact }).first().click();
/** 行き先は、下か左端のメニューに出る形と、常に出ているサイドバーに出る形がある。 */
const go = (name: string): Show => async (page) => {
  const menu = page.locator(".bottom-nav");
  if (await menu.isVisible()) await menu.getByRole("button", { name }).click();
  else await page.locator(".side-nav").getByRole("button", { name }).first().click();
};
const saves: Show = async (page) => {
  const menu = page.locator(".bottom-nav");
  if (await menu.isVisible()) await menu.getByRole("button", { name: /保存/ }).click();
  else await page.locator(".side-saves > .nav-item").click();
};
/** 一覧の上に重ねる「作品の詳細」を、カードの「その他」から開く。 */
const front = (index = 0): Show => async (page) => {
  await page.locator(".work-card").nth(index).getByRole("button", { name: /その他/ }).click();
  await press(page, "作品の詳細", true);
  await page.locator(".reader-front").waitFor();
};
const work = front();
const reader: Show = async (page) => { await page.locator(".work-card").first().locator(".work-card__read").click(); await page.locator(".online-document").first().waitFor(); };
const guide: Show = async (page) => { await reader(page); await press(page, "目次・しおり・検索"); };
const pick: Show = async (page) => { await press(page, "選択", true); for (const index of [0, 1]) await page.locator(".card-select").nth(index).click(); };

const SCREENS: Record<string, Show> = {
  "未読の作品を開いた所": async (page) => { await page.locator(".work-card").nth(1).locator(".work-card-cover").click(); await page.locator(".reader-overlay .reader-front").waitFor(); },
  "ライブラリ": async () => {},
  "作者の一覧": (page) => press(page, /^作者/),
  "シリーズの一覧": (page) => press(page, /^シリーズ/),
  "コレクションの一覧": (page) => press(page, /^コレクション/),
  "コレクション": async (page) => { await press(page, /^コレクション/); await page.locator(".group-grid button").first().click(); await page.getByRole("button", { name: "EPUBを書き出す" }).waitFor(); },
  "作者": (page) => press(page, /^作者 みなと/),
  "シリーズ": (page) => press(page, /^シリーズ .* を開く/),
  "絞り込み": (page) => press(page, /絞り込み/),
  "まとめて選ぶ": async (page) => { await pick(page); await page.locator(".selection-pick").click(); },
  "まとめて選ぶ・その他": async (page) => { await pick(page); await press(page, "その他", true); },
  "作品": work,
  "あらすじ": async (page) => { await work(page); await page.getByRole("tab", { name: "あらすじ" }).click(); await page.locator(".work-note > summary").first().click(); },
  "作品が入っているコレクション": async (page) => { await work(page); await press(page, /^コレクション：/); },
  "作品のコレクション": async (page) => { await work(page); await press(page, /^コレクション：/); await press(page, "追加・変更"); },
  "変更": async (page) => { await front(1)(page); await press(page, /^第\d+版/); await page.locator(".revision-list button").first().click(); await page.locator(".revision-text").first().waitFor(); },
  "画像": async (page) => { await front(2)(page); await press(page, /^画像/); await page.locator(".image-grid").waitFor(); },
  "EPUBを作る": async (page) => { await work(page); await page.locator(".reader-front").getByRole("button", { name: "その他の操作" }).click(); await press(page, "EPUBを書き出す"); },
  "読む": reader,
  "目次": guide,
  "本文の検索": async (page) => { await guide(page); await page.getByRole("tab", { name: "検索" }).click(); await page.getByLabel("本文内の検索語").fill("雨"); await page.locator(".reader-hits button").first().waitFor(); },
  "次に読む": async (page) => { await reader(page); await press(page, "次に読む", true); await page.locator(".reader-next-sheet .reader-neighbor").first().waitFor(); },
  "文字の設定": async (page) => { await reader(page); await press(page, "文字とページ送りの設定"); },
  "端末内": go("端末内"),
  "保存": saves,
  "保存・確認": async (page) => { await saves(page); await page.getByLabel("作品ページのURL").fill("https://www.pixiv.net/novel/show.php?id=9 https://www.pixiv.net/novel/show.php?id=10"); await press(page, "確認", true); },
  "処理状況": async (page) => { await saves(page); await page.getByRole("button", { name: /処理状況/ }).last().click(); },
  "自動保存": async (page) => { await saves(page); await page.locator(".job-row--link").click(); },
  "取得元": async (page) => { await saves(page); await press(page, "フォロー新着"); },
  "設定": go("設定"),
  "設定・接続": async (page) => { await go("設定")(page); await press(page, /接続中/); },
  "設定・文字": async (page) => { await go("設定")(page); await press(page, /文字と色/); },
  "設定・読み方": async (page) => { await go("設定")(page); await press(page, /読み方とページ送り/); },
};
/** 普段と違う様子でも開く画面。 */
const OTHER: [PhoneState, string[]][] = [
  ["trouble", ["ライブラリ", "保存", "処理状況", "自動保存", "設定"]],
  ["offline", ["ライブラリ", "端末内", "保存", "設定"]],
  ["empty", ["ライブラリ", "作者の一覧", "コレクションの一覧", "端末内", "保存", "処理状況"]],
];

async function count(page: Page, state: PhoneState, name: string, scale = 1): Promise<string[]> {
  await servePhone(page, state);
  // 端末の下の操作の帯。ブラウザーには無いので、実物と同じ高さを入れて、字やボタンが入り込まないか見る。
  await page.evaluate(() => document.documentElement.style.setProperty("--piep-android-bottom-inset", "32px"));
  await SCREENS[name](page);
  if (scale !== 1) await enlargeText(page, scale);
  await page.waitForTimeout(300);
  const { found } = await page.evaluate(layoutAudit);
  // 読書画面の操作は本文の上に重ねて出す。隠すと、下の本文がそのまま読める。
  const real = found.filter((line: string) => !/^COVERED .* under (header\.reader-toolbar|span\.reader-toolbar-title|div\.reader-panel|button\.reader-icon-button)/.test(line));
  const hidden = await page.evaluate(() => {
    const list = document.querySelector(".side-scroll"), current = [...list?.querySelectorAll("[aria-current=page]") ?? []].pop();
    if (!list || !current || !list.checkVisibility()) return [];
    const box = list.getBoundingClientRect(), row = current.getBoundingClientRect();
    if (box.right <= 0) return [];
    return row.bottom > box.bottom + 1 || row.top < box.top - 1 ? [`選択中の行き先が隠れている（${current.textContent}）`] : [];
  });
  const sideways = await page.evaluate(() => {
    const main = document.querySelector(".main-content");
    return document.documentElement.scrollWidth > innerWidth + 1 || (main && main.scrollWidth > main.clientWidth + 1) ? ["横に送れてしまう"] : [];
  });
  return [...real, ...hidden, ...sideways, ...(scale === 1 ? await page.evaluate(detailAudit) : [])].map((line) => `${state} ${name}  ${line}`);
}

// 形はここで決めるので、大きさや配色ごとの設定で繰り返さない。
test.beforeEach(({ page: _page }, testInfo) => { test.skip(testInfo.project.name !== "1200x800-light-100dpi"); });
test.use({ hasTouch: true });

for (const { width, height } of SHAPES) {
  test(`携帯の画面は ${width}×${height} で崩れない`, async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width, height });
    const broken: string[] = [];
    for (const name of Object.keys(SCREENS)) broken.push(...await count(page, "fine", name));
    for (const [state, names] of OTHER) for (const name of names) broken.push(...await count(page, state, name));
    expect(broken).toEqual([]);
  });
}

test("端末の文字を大きくしても崩れない", async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 360, height: 740 });
  const broken: string[] = [];
  for (const name of Object.keys(SCREENS)) broken.push(...await count(page, "fine", name, 1.3));
  expect(broken).toEqual([]);
});

// 表紙の幅とカードの高さは別々の変数なので、片方だけ直すと上下に余りが出る。
for (const width of [320, 360, 412]) {
  test(`幅 ${width} のカードで、表紙が題と上端をそろえ、日付の段まで届く`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await servePhone(page, "fine");
    const cards = await page.locator(".work-card").evaluateAll((nodes) => nodes.map((card) => {
      const edge = (part: string) => card.querySelector(part)!.getBoundingClientRect();
      return { top: Math.abs(edge(".work-card-cover").top - edge(".work-card__heading").top), bottom: edge(".work-card__facts").bottom - edge(".work-card-cover").bottom, share: edge(".work-card-cover").width / card.getBoundingClientRect().width };
    }));
    for (const { top, bottom, share } of cards) { expect(top).toBeLessThanOrEqual(3); expect(bottom).toBeGreaterThanOrEqual(-3); expect(share).toBeLessThanOrEqual(0.29); }
    expect(Math.min(...cards.map(({ bottom }) => bottom))).toBeLessThanOrEqual(3);
  });
}
for (const width of [600, 800, 1280]) {
  test(`幅 ${width} のカードで、表紙が余白だけを残して上から下まで届く`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await servePhone(page, "fine");
    // 題が長くて伸びたカードは余りが増えるので、いちばん低いカードで見る。
    const gap = await page.locator(".work-card .work-card-cover").evaluateAll((covers) => Math.min(...covers.map((cover) => {
      const card = cover.closest(".work-card")!.getBoundingClientRect(), box = cover.getBoundingClientRect();
      return box.top - card.top - (box.left - card.left);
    })));
    expect(Math.abs(gap)).toBeLessThanOrEqual(3);
    // 「読書中」のカードは、下の作品カードと左端をそろえる。
    const [shelf, card] = await Promise.all([".continue-card", ".work-card"].map((card) => page.locator(card).first().evaluate((node) => node.getBoundingClientRect().left)));
    expect(Math.abs(shelf - card)).toBeLessThanOrEqual(1);
  });
}

test("長押しは本文を開かず、作品の詳細を一覧の上に重ねる", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await servePhone(page, "fine");
  const box = (await page.locator(".work-card__title").first().boundingBox())!;
  await page.mouse.move(box.x + 10, box.y + 8);
  await page.mouse.down();
  const detail = page.getByRole("dialog", { name: "作品の詳細" });
  await expect(detail).toBeVisible();
  await page.mouse.up();
  await expect(page.locator(".reader-overlay")).toHaveCount(0);
  // 上に重ねた面を閉じても、詳細は残る。
  await detail.getByRole("button", { name: "その他の操作" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(detail).toBeVisible();
  await detail.getByRole("button", { name: "読む", exact: true }).click();
  await expect(page.locator(".reader-overlay")).toBeVisible();
  await expect(detail).toHaveCount(0);
});
