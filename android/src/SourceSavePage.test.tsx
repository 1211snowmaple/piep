import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SourceSavePage } from "./SourceSavePage";
import { MAX_PAGE_WORKS, parsePageWorks, type BrowserState } from "./sourceBrowser";

const api = vi.hoisted(() => ({ invoke: vi.fn(), shelf: { libraryId: "shelf" } as object | null }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke }));
vi.mock("./pcApi", () => ({ pcErrorMessage: (error: { message: string }) => error.message }));
vi.mock("./shelf", () => ({ connectedShelf: () => api.shelf, connectedShelfKey: () => api.shelf ? "shelf" : null }));
vi.mock("./workList", () => ({ statusQueryKey: ["pc-status"] }));

const novel = (id: number | string) => `https://www.pixiv.net/novel/show.php?id=${id}`;
const listUrl = "https://www.pixiv.net/novel/bookmark_new.php";
const row = (id: number, title = `題${id}`) => ({ href: novel(id), title, author: "作者" });
const list = (patch: object = {}) => ({ allowed: true, items: [], waiting: [], refused: [], ...patch });
const browser = { open: vi.fn(), place: vi.fn(), show: vi.fn(), back: vi.fn(), forward: vi.fn(), reload: vi.fn(), read: vi.fn() };
const nativeWindow = window as unknown as {
  piepAndroidBrowser?: typeof browser;
  piepAndroidBrowserState?: (state: BrowserState) => void;
  piepAndroidBrowserRead?: (value: unknown) => void;
  piepAndroidSourceBack?: () => boolean;
};
let answers: Record<string, () => Promise<unknown>>;

/** サーバーの返事を待つ間だけ出る文。 */
const asking = "読み込んでいます。";

async function show(covered = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenRequests = vi.fn();
  const ui = (hidden: boolean) => <QueryClientProvider client={client}><SourceSavePage source="pixiv" covered={hidden} onSource={vi.fn()} onOpenRequests={onOpenRequests} /></QueryClientProvider>;
  const view = render(ui(covered));
  // 返事が画面に出るまで待つ。決まった時間だけ待つと、混んでいるときに間に合わない。
  if (api.shelf) expect(screen.getByText(asking)).toBeTruthy();
  await waitFor(() => expect(screen.queryByText(asking)).toBeNull());
  return { onOpenRequests, cover: (hidden: boolean) => view.rerender(ui(hidden)) };
}
const arrive = (patch: Partial<BrowserState> = {}) => act(() => nativeWindow.piepAndroidBrowserState?.({ url: listUrl, back: false, forward: false, loading: false, failed: false, ...patch }));
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const box = (name: RegExp) => screen.getByRole<HTMLInputElement>("checkbox", { name });
const readPage = async () => { await act(async () => { fireEvent.click(button("作品を読み取る")); }); };
const calls = (name: string) => api.invoke.mock.calls.filter(([command]) => command === name);

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  api.shelf = { libraryId: "shelf" };
  answers = {
    pc_save_requests: () => Promise.resolve(list()),
    pc_saved_works: () => Promise.resolve(["2"]),
    pc_request_saves: () => Promise.resolve({ accepted: 1, refused: [], waiting: 0, message: null }),
  };
  api.invoke.mockImplementation((command: string) => answers[command]());
  browser.read.mockImplementation(() => nativeWindow.piepAndroidBrowserRead?.({ url: listUrl, title: "", rows: [row(1), row(2), row(3)] }));
  nativeWindow.piepAndroidBrowser = browser;
});
afterEach(() => { cleanup(); delete nativeWindow.piepAndroidBrowser; vi.unstubAllGlobals(); });

it("ページから戻った値は、開いている取得元の作品だけを受け入れる", () => {
  const rows = [
    { href: novel(1), title: " 一行目\n二行目 ", author: 7 }, { href: novel(1), title: "重複" },
    { href: "https://example.com/novel/show.php?id=9" }, { href: novel("1x") }, { href: "javascript:alert(1)" },
    { href: "https://name.fanbox.cc/posts/8" }, null, "x", {},
  ];
  expect(parsePageWorks("pixiv", { url: listUrl, title: "", rows })).toEqual({
    url: listUrl, works: [{ source: "pixiv", sourceId: "1", title: "一行目 二行目", author: "" }], current: null, truncated: false,
  });
  for (const value of [null, "x", {}, { url: listUrl, rows: "x" }, { url: "https://example.com/", rows }, { url: "https://pixiv.net.example.org/", rows }]) expect(parsePageWorks("pixiv", value)).toBeNull();
  expect(parsePageWorks("pixiv", { url: novel(5), title: "開いている作品", rows })?.current).toBe("5");
  const many = parsePageWorks("pixiv", { url: listUrl, title: "", rows: Array.from({ length: MAX_PAGE_WORKS + 1 }, (_, id) => row(id + 1)) });
  expect([many?.works.length, many?.truncated]).toEqual([MAX_PAGE_WORKS, true]);
});

it("一覧から読み取り、保存済みを除いて選び、題を付けてまとめて送る", async () => {
  await show();
  expect(button("作品を読み取る").disabled).toBe(true);
  arrive();
  await readPage();
  expect(calls("pc_saved_works")[0][1]).toMatchObject({ source: "pixiv", ids: ["1", "2", "3"] });
  expect(screen.getByText("3作品のうち2作品を選択")).toBeTruthy();
  expect(box(/題2/).disabled).toBe(true);
  expect(screen.getByText("保存済み")).toBeTruthy();
  fireEvent.click(box(/題3/));
  answers.pc_save_requests = () => Promise.resolve(list({ items: [{ requestId: "r", source: "pixiv", sourceId: "1", status: "accepted", reason: null, title: "題1", createdAt: 1, updatedAt: 1 }] }));
  await act(async () => { fireEvent.click(button("1作品を保存")); });
  expect(calls("pc_request_saves")[0][1]).toMatchObject({ works: [{ source: "pixiv", sourceId: "1", title: "題1" }] });
  expect(await screen.findByText("待機中")).toBeTruthy();
  fireEvent.click(button("すべて選択"));
  expect(screen.getByText("3作品のうち1作品を選択")).toBeTruthy();
  fireEvent.click(button("解除"));
  expect(button("作品を保存").disabled).toBe(true);
});

it("作品のページでは、その作品だけを選んでおく", async () => {
  browser.read.mockImplementation(() => nativeWindow.piepAndroidBrowserRead?.({ url: novel(3), title: "この作品", rows: [row(1)] }));
  await show();
  arrive({ url: novel(3) });
  await readPage();
  expect([box(/この作品/).checked, box(/題1/).checked]).toEqual([true, false]);
});

it("保存できなかった作品は理由を出し、選んだままにする", async () => {
  answers.pc_request_saves = () => Promise.resolve({ accepted: 1, refused: [{ source: "pixiv", sourceId: "3", message: "多すぎます" }], waiting: 0, message: null });
  await show();
  arrive();
  await readPage();
  await act(async () => { fireEvent.click(button("2作品を保存")); });
  expect(screen.getByRole("alert").textContent).toBe("1作品を保存できません。多すぎます");
  expect([box(/題1/).checked, box(/題3/).checked]).toEqual([false, true]);
});

it("返事の無かった依頼は未送信と示し、届いたら知らせを下げる", { timeout: 15_000 }, async () => {
  answers.pc_request_saves = () => Promise.resolve({ accepted: 0, refused: [], waiting: 2, message: "返事なし" });
  await show();
  arrive();
  await readPage();
  answers.pc_save_requests = () => Promise.resolve(list({ waiting: [{ requestId: "r", source: "pixiv", sourceId: "1" }] }));
  await act(async () => { fireEvent.click(button("2作品を保存")); });
  expect(await screen.findByText("未送信")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toBe("返事なし（2作品）");
  answers.pc_save_requests = () => Promise.resolve(list());
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull(), { timeout: 6_000 });
});

it("別の場所のページと、読めなかったページでは候補を出さない", async () => {
  await show();
  arrive({ url: "https://accounts.example.com/" });
  expect(button("作品を読み取る").disabled).toBe(true);
  arrive();
  browser.read.mockImplementation(() => nativeWindow.piepAndroidBrowserRead?.(null));
  await readPage();
  expect(screen.getByRole("alert").textContent).toContain("見つかりません");
});

it("上に別の面が開いたら重ねたページを隠し、戻るは候補・ページの順に戻す", async () => {
  const view = await show();
  expect(browser.show).toHaveBeenLastCalledWith(true);
  view.cover(true);
  expect(browser.show).toHaveBeenLastCalledWith(false);
  expect(nativeWindow.piepAndroidSourceBack?.()).toBe(false);
  view.cover(false);
  arrive({ back: true });
  await readPage();
  expect(browser.show).toHaveBeenLastCalledWith(false);
  act(() => { expect(nativeWindow.piepAndroidSourceBack?.()).toBe(true); });
  await waitFor(() => expect(browser.show).toHaveBeenLastCalledWith(true));
  expect(browser.back).not.toHaveBeenCalled();
  act(() => { expect(nativeWindow.piepAndroidSourceBack?.()).toBe(true); });
  expect(browser.back).toHaveBeenCalledOnce();
  arrive({ back: false });
  expect(nativeWindow.piepAndroidSourceBack?.()).toBe(false);
});

it("許可の無い端末と、つながっていないときは、取得元のページを開かない", async () => {
  answers.pc_save_requests = () => Promise.resolve(list({ allowed: false }));
  await show();
  expect(await screen.findByText(/作品を保存できません/)).toBeTruthy();
  cleanup();
  browser.open.mockClear();
  api.shelf = null;
  await show();
  expect(screen.getByText(/サーバーに接続すると使えます/)).toBeTruthy();
  expect(browser.open).not.toHaveBeenCalled();
});

it("指定した区間のページを順に開いて読み、一つの候補にまとめる", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    localStorage.clear();
    await show();
    arrive();
    fireEvent.click(button("1ページ"));
    // 範囲の面は、重ねた取得元のページより上に出す。
    expect(browser.show).toHaveBeenLastCalledWith(false);
    fireEvent.click(button("ページを指定"));
    fireEvent.change(screen.getByLabelText("最初のページ"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("最後のページ"), { target: { value: "4" } });
    fireEvent.click(button("この範囲にする"));
    expect(button("3〜4ページ")).toBeTruthy();

    let at = listUrl;
    browser.open.mockClear();
    browser.open.mockImplementation((next: string) => { at = next; arrive({ url: next }); });
    browser.read.mockImplementation(() => nativeWindow.piepAndroidBrowserRead?.({ url: at, title: "", rows: at === listUrl ? [row(1)] : [row(Number(at.slice(-1)) * 10)] }));
    await readPage();
    expect(button("中止")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(browser.open.mock.calls.map(([url]) => url)).toEqual([`${listUrl}?p=3`, `${listUrl}?p=4`]);
    expect(screen.getByText("2作品のうち2作品を選択")).toBeTruthy();
    expect(screen.queryByText("題1")).toBeNull();
  } finally { vi.useRealTimers(); localStorage.clear(); }
});
