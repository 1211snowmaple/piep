import { expect, test, type Page } from "@playwright/test";

/**
 * 画面を移ったときのスクロール位置を確認する。
 * 読み込み途中で画面が短いと、ブラウザーは元の位置を表示できる範囲に丸める。
 * この動きを調べるには、実際に描画するブラウザーが要る。
 */

const MAIN = "#main-content";

/** 位置の復元は幅・明暗・DPI に依らないので、一つの組み合わせで確かめる。 */
function onlyOnce(name: string) {
  test.skip(name !== "1200x800-light-100dpi", "Position behaviour has no size, theme or DPI axis");
}

async function scrollMain(page: Page, top: number) {
  await page.evaluate(async ([selector, value]) => {
    const main = document.querySelector(selector as string)!;
    // スクロールバーに触ったことを先に伝える。利用者が移動すると、復元中でも操作が優先される。
    main.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    main.scrollTop = value as number;
    // 描画時に起きるスクロールの通知で位置が記録される。描画が進むのを待つ。
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    await frame();
    await frame();
  }, [MAIN, top]);
}

const mainScrollTop = (page: Page) => page.evaluate((selector) => document.querySelector(selector)!.scrollTop, MAIN);

/**
 * 短い表示に切り替えると、以前の位置はブラウザーが収まる範囲に丸める。その上限を返す。
 */
const maxScrollTop = (page: Page) => page.evaluate((selector) => {
  const main = document.querySelector(selector)!;
  return Math.max(0, main.scrollHeight - main.clientHeight);
}, MAIN);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("piep.nav-railed", "false");
    localStorage.setItem("piep.library-view", "compact");
  });
});

test("going back returns to the row the work was opened from", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  await page.goto("/#/library");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  await page.waitForTimeout(400);

  await scrollMain(page, 500);
  expect(await mainScrollTop(page)).toBe(500);

  // 操作の自動スクロールで出発位置が変わらないよう、クリックの通知だけを送る。
  await page.getByRole("link", { name: /を開く$/ }).first().dispatchEvent("click");
  await expect(page).toHaveURL(/#\/works\//);
  // 住所が変わった瞬間ではなく、行き先が出てから測る。分割読み込みのあいだは
  // 前の画面を出したままにする（白い枠へ置き換えない）ので、住所の変化と
  // 画面の入れ替わりは同じ瞬間ではない。**利用者が見るのも入れ替わった後**で、
  // その時点で上から始まっていることがこの試験の言いたいことである。
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeHidden();
  await expect.poll(() => mainScrollTop(page), { timeout: 4000 }).toBe(0);

  await page.getByLabel("前の画面へ戻る").click();
  await expect(page).toHaveURL(/#\/library/);
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  // 一覧が高さを確定するまで復元をやり直すので、元の位置に戻るのを待つ。
  await expect.poll(() => mainScrollTop(page), { timeout: 8000 }).toBe(500);
});

test("the history controls say whether they lead anywhere", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  await page.goto("/#/library");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();

  // 開いた直後には履歴が無い。押しても反応しない操作に見えないよう、ボタンを無効にする。
  await expect(page.getByLabel("前の画面へ戻る")).toBeDisabled();
  await expect(page.getByLabel("次の画面へ進む")).toBeDisabled();

  await page.getByRole("link", { name: /を開く$/ }).first().click();
  await expect(page).toHaveURL(/#\/works\//);
  await expect(page.getByLabel("前の画面へ戻る")).toBeEnabled();
  await expect(page.getByLabel("次の画面へ進む")).toBeDisabled();

  await page.getByLabel("前の画面へ戻る").click();
  await expect(page).toHaveURL(/#\/library/);
  await expect(page.getByLabel("次の画面へ進む")).toBeEnabled();
});

test("choosing a tab does not move the page", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  await page.goto("/#/works/101?tab=content");
  await expect(page.getByRole("tab", { name: "本文" })).toBeVisible();
  await page.waitForTimeout(400);

  await scrollMain(page, 300);
  const before = await mainScrollTop(page);
  expect(before).toBeGreaterThan(0);

  // タブを変えた後も、切り替え先に収まる範囲で前の位置を保つ。
  await page.getByRole("tab", { name: "概要" }).click();
  await page.waitForTimeout(600);
  expect(await mainScrollTop(page)).toBe(Math.min(before, await maxScrollTop(page)));
});

test("the reader returns to the detail screen instead of opening a second one", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  await page.goto("/#/works/101?tab=assets");
  await expect(page.getByRole("tab", { name: /画像・添付/ })).toBeVisible();

  await page.getByRole("button", { name: /^(読む|続きを読む)$/ }).first().click();
  await expect(page).toHaveURL(/#\/reader\/101/);

  await page.getByLabel("作品の詳細へ戻る").click();
  // 履歴を戻ると、読書を始めたときのタブも復元される。
  await expect(page).toHaveURL(/#\/works\/101\?tab=assets/);
  // 読書画面は進む側の履歴にある。
  await expect(page.getByLabel("次の画面へ進む")).toBeEnabled();
});

test("choosing a library tab does not move the page either", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  await page.goto("/#/library");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  await page.waitForTimeout(300);

  await scrollMain(page, 400);
  const before = await mainScrollTop(page);
  expect(before).toBeGreaterThan(0);
  // 画面外のタブを表示するための自動スクロールを避け、切り替え前の位置を保つ。
  await page.getByRole("tab", { name: /^作者/ }).dispatchEvent("click");
  await page.waitForTimeout(600);
  expect(await mainScrollTop(page)).toBe(Math.min(before, await maxScrollTop(page)));
});

test("opening another library shelf starts that listing at the top", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  await page.goto("/#/library");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  await page.waitForTimeout(300);

  await scrollMain(page, 500);
  expect(await mainScrollTop(page)).toBe(500);

  // 同じパスでも、別の棚を開くときは一覧の先頭から見る。前の位置を引き継ぐと先頭を見落とす。
  await page.getByRole("button", { name: /^お気に入り 84$/ }).click();
  await expect(page).toHaveURL(/#\/library\?favorite=1/);
  await expect.poll(() => mainScrollTop(page), { timeout: 8000 }).toBe(0);
});

test("reselecting the active library shelf returns it to the top", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  await page.goto("/#/library");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  await page.waitForTimeout(300);

  await scrollMain(page, 500);
  expect(await mainScrollTop(page)).toBe(500);
  await page.getByRole("button", { name: /^すべて 1,284$/ }).click();
  await expect.poll(() => mainScrollTop(page), { timeout: 8000 }).toBe(0);
  await expect(page).toHaveURL(/#\/library$/);
});

test("an author screen opens at its profile, not at its works", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  await page.setViewportSize({ width: 900, height: 480 });
  // 行では短い見本が一画面に収まり、送る先がない。
  await page.addInitScript(() => localStorage.setItem("piep.library-view.library-entities", "gallery"));
  await page.goto("/#/library?tab=people");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  await page.waitForTimeout(300);

  // 作者の詳細は、仮想化した一覧のスクロール位置にかかわらず、プロフィールから始める。
  await scrollMain(page, 180);
  expect(await mainScrollTop(page)).toBeGreaterThan(0);

  await page.getByRole("link", { name: /を開く$/ }).first().dispatchEvent("click");
  await expect(page).toHaveURL(/#\/people\//);
  // 保存した設定が初回描画の後に届くと、以前はページ変更と判断してプロフィールを通り過ぎた。
  await page.waitForTimeout(900);
  expect(await mainScrollTop(page)).toBe(0);
});

test("an author cannot leak its scroll position into the library history entry", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  await page.goto("/#/library?tab=people");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  await expect.poll(() => mainScrollTop(page)).toBe(0);

  await page.getByRole("link", { name: /を開く$/ }).first().dispatchEvent("click");
  await expect(page).toHaveURL(/#\/people\//);
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeHidden();

  // 一覧が出そろうまでは高さが決まらない。途中の下端を覚えると、戻った時の下端と合わない。
  await expect(page.locator(MAIN).getByText(/^すべて表示しました/)).toBeVisible();
  await page.waitForTimeout(200);
  await scrollMain(page, 1_000_000);
  const authorBottom = await mainScrollTop(page);
  expect(authorBottom).toBeGreaterThan(0);

  await page.getByLabel("前の画面へ戻る").click();
  await expect(page).toHaveURL(/#\/library\?tab=people/);
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  await expect.poll(() => mainScrollTop(page), { timeout: 8000 }).toBe(0);

  // 戻ると進むの両方で、ライブラリと作者詳細の位置を別々に復元する。
  await page.getByLabel("次の画面へ進む").click();
  await expect(page).toHaveURL(/#\/people\//);
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeHidden();
  await expect.poll(() => mainScrollTop(page), { timeout: 8000 }).toBe(authorBottom);

  // 戻って別の作者を開くと履歴の番号は再利用される。古い作者の位置が残らないことを確かめる。
  const firstAuthorUrl = page.url();
  await page.getByLabel("前の画面へ戻る").click();
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  await page.getByRole("link", { name: /を開く$/ }).nth(1).dispatchEvent("click");
  await expect(page).toHaveURL(/#\/people\//);
  expect(page.url()).not.toBe(firstAuthorUrl);
  await expect.poll(() => mainScrollTop(page), { timeout: 8000 }).toBe(0);

  await page.getByLabel("前の画面へ戻る").click();
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();
  await page.getByLabel("次の画面へ進む").click();
  await expect(page).toHaveURL(/#\/people\//);
  await expect.poll(() => mainScrollTop(page), { timeout: 8000 }).toBe(0);
});

test("the filter spotlight switches sections without default scrolling", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  await page.goto("/#/library");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();

  await page.getByRole("button", { name: "絞り込み" }).click();
  const spotlight = page.getByRole("dialog", { name: "詳細フィルター" });
  const apply = spotlight.getByRole("button", { name: "適用" });
  await expect(apply).toBeVisible();

  // 絞り込み条件を切り替えても枠の位置と高さを保ち、各条件を先頭から表示する。
  await page.setViewportSize({ width: 900, height: 600 });
  await page.waitForTimeout(300);
  const stableFrame = await spotlight.evaluate((dialog) => ({
    height: dialog.clientHeight,
    top: dialog.getBoundingClientRect().top,
  }));
  for (const name of [/^基本/, /^保存状態/, /^作者/, /^タグ/, /^日付/, /^内容・ファイル/]) {
    await spotlight.getByRole("tab", { name }).click();
    await page.waitForTimeout(80);
    expect(await spotlight.evaluate((dialog) => {
      const panel = dialog.querySelector(".filter-spotlight__panel") as HTMLElement;
      const button = [...dialog.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === "適用")!;
      return {
        height: dialog.clientHeight,
        top: dialog.getBoundingClientRect().top,
        dialogOverflows: dialog.scrollHeight > dialog.clientHeight,
        panelStartsAtTop: panel.scrollTop === 0,
        applyOnScreen: button.getBoundingClientRect().bottom <= window.innerHeight,
      };
    })).toEqual({ ...stableFrame, dialogOverflows: false, panelStartsAtTop: true, applyOnScreen: true });
  }

  // 選んだ条件が多いときは要約行の中だけをスクロールし、操作列とダイアログの幅を保つ。
  await spotlight.getByRole("tab", { name: /^作者/ }).click();
  for (const author of ["青葉しおり", "遠野つむぎ", "架空の創作者＠制作中", "mizu atelier"]) {
    await spotlight.getByRole("button", { name: `${author}を含める作者へ追加` }).click();
  }
  await spotlight.getByRole("button", { name: "白鳥ケイを除外する作者へ追加" }).click();
  await spotlight.getByRole("tab", { name: /^タグ/ }).click();
  const includeTagButtons = spotlight.getByRole("button", { name: /を含めるタグへ追加/ });
  for (let index = 0; index < 4; index += 1) await includeTagButtons.nth(index).click();
  await spotlight.getByRole("tab", { name: /^内容・ファイル/ }).click();
  const includedLane = spotlight.getByRole("region", { name: "含める条件" });
  const includedTokens = includedLane.getByLabel("含める条件の選択項目");
  const nextIncluded = includedLane.getByRole("button", { name: "含める条件を後ろへ" });
  await expect(nextIncluded).toBeVisible();
  await expect(nextIncluded).toBeEnabled();
  const leftBefore = await includedTokens.evaluate((element) => element.scrollLeft);
  await nextIncluded.click();
  await expect.poll(() => includedTokens.evaluate((element) => element.scrollLeft)).toBeGreaterThan(leftBefore);
  await expect(includedLane.getByRole("button", { name: "含める条件を前へ" })).toBeEnabled();
  expect(await spotlight.evaluate((dialog) => {
    const summary = dialog.querySelector(".filter-spotlight__selection-summary") as HTMLElement;
    const lanes = [...summary.querySelectorAll<HTMLElement>(".filter-spotlight__selection-lane")];
    const actions = dialog.querySelector(".filter-form__actions") as HTMLElement;
    const reset = [...actions.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === "リセット")!;
    const applyButton = [...actions.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === "適用")!;
    return {
      height: dialog.clientHeight,
      top: dialog.getBoundingClientRect().top,
      dialogHasHorizontalOverflow: dialog.scrollWidth > dialog.clientWidth,
      summaryHasHorizontalOverflow: summary.scrollWidth > summary.clientWidth,
      summaryUsesFullWidthRows: lanes.every((lane) => lane.clientWidth >= summary.clientWidth - 32),
      summaryRowsAreStacked: lanes[1].getBoundingClientRect().top >= lanes[0].getBoundingClientRect().bottom,
      actionsHaveHorizontalOverflow: actions.scrollWidth > actions.clientWidth,
      actionsShareRow: Math.abs(reset.getBoundingClientRect().top - applyButton.getBoundingClientRect().top) < 2,
      applyOnScreen: applyButton.getBoundingClientRect().bottom <= window.innerHeight,
    };
  })).toEqual({
    ...stableFrame,
    dialogHasHorizontalOverflow: false,
    summaryHasHorizontalOverflow: false,
    summaryUsesFullWidthRows: true,
    summaryRowsAreStacked: true,
    actionsHaveHorizontalOverflow: false,
    actionsShareRow: true,
    applyOnScreen: true,
  });
});

test("the page you were on survives opening something from it", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  // 見本に複数ページができるよう、1 ページを 5 件にする。
  await page.addInitScript(() => {
    localStorage.setItem("piep.paging-mode", JSON.stringify("pages"));
    localStorage.setItem("piep.page-size", JSON.stringify(5));
  });
  await page.goto("/#/library?tab=people");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();

  // 作者・シリーズは全件数を数えるので、最終ページが分かる。
  await expect(page.locator(".list-pager")).toContainText("6件中 1 / 2ページ");

  await page.getByRole("button", { name: "2ページ目" }).click();
  await expect(page).toHaveURL(/page=2/);

  await page.getByRole("link", { name: /を開く$/ }).first().click();
  await expect(page).toHaveURL(/#\/people\//);

  // 設定の読み込みが一度の描画に間に合わず、スクロール方式とみなして URL のページ番号を消すことがあった。
  await page.getByLabel("前の画面へ戻る").click();
  await expect(page).toHaveURL(/page=2/);
});

test("search options sit on one line beneath the search field", async ({ page }, testInfo) => {
  onlyOnce(testInfo.project.name);
  await page.goto("/#/library");
  await expect(page.getByRole("combobox", { name: "ライブラリを検索" })).toBeVisible();

  // 検索欄と隣の操作の高さが違っても、中央でそろえる。
  const centres = await page.evaluate(() => {
    const row = document.querySelector(".library-toolbar") as HTMLElement;
    // タブごとに意味を持たない道具は、消さずに `display: contents` の包みへ入れて
    // 隠す。包みは箱を持たないので、行の子をそのまま測ると中の押しボタンを丸ごと
    // 見落とす。包みは開いてから測る。
    const controls = [...row.children].flatMap((child) =>
      getComputedStyle(child).display === "contents" ? [...child.children] : [child]);
    return controls
      .map((child) => child.getBoundingClientRect())
      .filter((rect) => rect.height > 0)
      .map((rect) => Math.round(rect.top + rect.height / 2));
  });
  expect(centres.length).toBeGreaterThan(2);
  expect(new Set(centres).size).toBe(1);
});
