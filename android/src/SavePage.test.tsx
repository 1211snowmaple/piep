import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SavesPageState } from "./appHistory";
import type { PcConnectionStatus } from "./pcApi";
import { JobsPage } from "./JobsPage";
import { checkSummary, SavePage } from "./SavePage";
import { clearNotice, useEditNotice } from "./editNotice";
import { saveState } from "@shared/saveState";
import { requestSaves, saveTargetsFrom } from "./saveRequests";

const api = vi.hoisted(() => ({ invoke: vi.fn(), lookupPcWork: vi.fn(), searchPcWorks: vi.fn(), shelf: { libraryId: "shelf" } as object | null }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke, isTauri: () => true, convertFileSrc: (path: string) => path }));
vi.mock("./pcApi", async (original) => ({ ...await original<typeof import("./pcApi")>(), lookupPcWork: api.lookupPcWork, searchPcWorks: api.searchPcWorks }));
vi.mock("./shelf", () => ({ connectedShelf: () => api.shelf, connectedShelfKey: () => api.shelf ? "shelf" : null }));

const status = { paired: true, reachable: true, url: "https://shelf.example:8443", deviceName: "通勤用" } as PcConnectionStatus;
const url = "https://www.pixiv.net/novel/show.php?id=42";
const request = { requestId: "r", source: "pixiv", sourceId: "42", status: "accepted", reason: null, title: null, createdAt: 1, updatedAt: 1 };
const failed = { ...request, requestId: "f", sourceId: "43", status: "attention", reason: "source_busy", title: "失敗した作品", updatedAt: 5 };
const delivery = (patch: object = {}) => ({ accepted: 0, refused: [], waiting: 0, message: null, ...patch });
const list = (patch: object = {}) => ({ allowed: true, items: [], waiting: [], refused: [], ...patch });
const check = (patch: object = {}) => ({ allowed: true, sources: ["pixiv"], checking: false, next: null, enabled: false, schedules: [], last: null, ...patch });
let answers: Record<string, (args: Record<string, unknown>) => Promise<unknown>>;
const calls = { onSharedDone: vi.fn(), onOpenWork: vi.fn(), onOpenDetail: vi.fn(), onOpenList: vi.fn(), onOpenPage: vi.fn(), onShowJobs: vi.fn(), onShowUpdates: vi.fn(), onShowLibrary: vi.fn(), onShowSettings: vi.fn() };

const Notice = () => <output>{useEditNotice()?.text}</output>;
function show(shared: string | null = null, connection = status) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (text: string | null, at = 1): SavesPageState => ({ name: "saves", shared: text === null ? null : { text, at } });
  const ui = (state: SavesPageState) => <QueryClientProvider client={client}><SavePage page={state} status={connection} {...calls} /><Notice /></QueryClientProvider>;
  const view = render(ui(page(shared)));
  return { share: (text: string, at: number) => view.rerender(ui(page(text, at))) };
}
const showJobs = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><JobsPage onOpenDetail={calls.onOpenDetail} onOpenPage={calls.onOpenPage} /></QueryClientProvider>);
const field = () => screen.getByLabelText<HTMLInputElement>("作品ページのURL");
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const sent = (command = "pc_request_saves") => api.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args as Record<string, unknown>);
const press = (name: string | RegExp) => act(async () => { fireEvent.click(button(name)); });

beforeEach(() => {
  vi.resetAllMocks();
  api.shelf = { libraryId: "shelf" };
  api.lookupPcWork.mockResolvedValue(null);
  api.searchPcWorks.mockResolvedValue({ items: [], nextCursor: null, totalEstimate: 0 });
  answers = {
    pc_save_requests: () => Promise.resolve(list()),
    pc_request_saves: (args) => Promise.resolve(delivery({ accepted: (args.works as unknown[]).length })),
    pc_update_check: () => Promise.resolve(check()),
    pc_saved_works: () => Promise.resolve(["42"]),
    pc_withdraw_saves: () => Promise.resolve(null),
  };
  api.invoke.mockImplementation((command: string, args: Record<string, unknown>) => answers[command](args));
});
afterEach(() => { cleanup(); clearNotice(); });

it("共有の文から、保存できる作品の URL だけを読む", () => {
  const pixiv = [{ source: "pixiv", sourceId: "42" }];
  for (const text of [`題名 | 作者 #pixiv ${url}`, `「${url}」を読んだ`, `(${url}).`, "pixiv://novels/42", `${url} ${url}`]) expect(saveTargetsFrom(text)).toEqual(pixiv);
  expect(saveTargetsFrom("https://name.fanbox.cc/posts/7?from=share")).toEqual([{ source: "fanbox", sourceId: "7" }]);
  expect(saveTargetsFrom(`${url} https://name.fanbox.cc/posts/7`)).toHaveLength(2);
  for (const text of ["", "42", "https://www.pixiv.net/artworks/42", "http://www.pixiv.net/novel/show.php?id=42", "https://pixiv.net.example.org/novel/show.php?id=42"]) expect(saveTargetsFrom(text)).toEqual([]);
});

it("やり直せるのは、結果が変わりうるときだけ", () => {
  const state = (over: object) => saveState({ ...request, reason: null, ...over });
  expect(state({ status: "saved" })).toMatchObject({ tone: "saved", retry: false, open: true });
  expect(state({ status: "saved", reason: "incomplete" })).toMatchObject({ tone: "failed", retry: true, open: true });
  expect(state({ status: "attention", reason: "missing" })).toMatchObject({ retry: false, open: false });
  for (const reason of ["auth_required", "restricted", "source_busy", "failed"]) expect(state({ status: "attention", reason }).retry).toBe(true);
  expect(state({ status: "attention", reason: "auth_required" })).toMatchObject({ reconnect: true, text: "pixivの接続が切れています" });
  expect(state({ status: "saving" }).active).toBe(true);
});

it("共有で開いても、作品を見て押すまで送らない", async () => {
  show(`題名 ${url}`);
  const sheet = screen.getByRole("dialog", { name: "共有された作品を保存" });
  expect(await within(sheet).findByText("pixivの小説 42")).toBeTruthy();
  expect(sent()).toHaveLength(0);
  await press("1作品を保存");
  expect(sent()).toEqual([{ library: { libraryId: "shelf" }, works: [{ source: "pixiv", sourceId: "42", title: null }] }]);
  expect(calls.onSharedDone).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("status", { hidden: true }).textContent).toBe("1作品の保存を始めました");
});

it("開いている間に別の作品が共有されたら、その作品に替わる", async () => {
  const view = show(url);
  view.share("https://name.fanbox.cc/posts/7", 2);
  expect(await screen.findByText("FANBOXの投稿 7")).toBeTruthy();
});

it("貼り付けた文字を読み、いくつもあれば保存していない作品だけを送る", async () => {
  Object.assign(window, { piepAndroidClipboard: { read: () => `${url}\nhttps://www.pixiv.net/novel/show.php?id=43` } });
  show();
  await waitFor(() => expect(button("貼り付け").disabled).toBe(false));
  await press("貼り付け");
  expect(field().value).toContain("id=43");
  await press(await screen.findByRole("button", { name: "1作品を保存" }).then(() => "1作品を保存"));
  expect(sent()[0].works).toEqual([{ source: "pixiv", sourceId: "43", title: null }]);
  expect(field().value).toBe("");
});

it("保存できない URL は理由を出し、断られたら入力を残す", async () => {
  show();
  await waitFor(() => expect(button("貼り付け").disabled).toBe(false));
  fireEvent.change(field(), { target: { value: "https://www.pixiv.net/artworks/1" } });
  await press("確認");
  expect(screen.getByText("このURLの作品は保存できません")).toBeTruthy();
  await press("閉じる");
  answers.pc_request_saves = () => Promise.resolve(delivery({ refused: [{ source: "pixiv", sourceId: "42", message: "多すぎます" }] }));
  fireEvent.change(field(), { target: { value: url } });
  await press("確認");
  await screen.findByRole("button", { name: "1作品を保存" });
  await press("1作品を保存");
  expect(screen.getByRole("alert").textContent).toBe("多すぎます");
  expect(field().value).toBe(url);
});

it("保存済みの作品は、改稿の確認か作品を開くかを選べる", async () => {
  const work = { id: "w", source: "pixiv", sourceId: "42", title: "雨のあと", authorName: "作者", savedAt: "2026-01-01T00:00:00Z" };
  api.lookupPcWork.mockResolvedValue(work);
  show(url);
  await screen.findByRole("button", { name: "作品を開く" });
  await press("作品を開く");
  expect(calls.onOpenDetail).toHaveBeenCalledWith(work);
});

it("失敗・未送信・待機中を並べ、その場で取り消しと再試行ができる", async () => {
  answers.pc_save_requests = () => Promise.resolve(list({ items: [{ ...request, requestId: "a", status: "saving", title: "保存中の作品" }, { ...request, requestId: "b" }, failed], waiting: [{ requestId: "u", source: "pixiv", sourceId: "44", title: "送れていない作品" }] }));
  show();
  await screen.findByText("送れていない作品");
  await press("中止");
  await press("取り消す");
  // 保存している最中の作品は取り下げない。
  expect(sent("pc_withdraw_saves").map((args) => args.requestIds)).toEqual([["b"], ["u"]]);
  await press("再試行");
  expect(sent()[0]).toMatchObject({ works: [{ source: "pixiv", sourceId: "43" }] });
});

it("接続が切れた取得元は、直し方を見せてからまとめて再試行する", async () => {
  answers.pc_save_requests = () => Promise.resolve(list({ items: ["1", "2", "3"].map((id) => ({ ...failed, requestId: id, sourceId: id, reason: "auth_required" })) }));
  show();
  fireEvent.click((await screen.findAllByRole("button", { name: "対処方法" }))[0]);
  const sheet = screen.getByRole("dialog", { name: "pixivに接続し直すには" });
  await act(async () => { fireEvent.click(within(sheet).getByRole("button", { name: "再試行" })); });
  expect(sent()[0].works).toHaveLength(3);
  expect(screen.getByRole("button", { name: "ほか1件の失敗を見る" })).toBeTruthy();
});

it("許可の無い端末と、つながっていないときは、入力欄の場所に次にすることを出す", async () => {
  answers.pc_save_requests = () => Promise.resolve(list({ allowed: false }));
  show();
  await screen.findByText("この端末からは作品を保存できません");
  expect(screen.queryByLabelText("作品ページのURL")).toBeNull();
  await press("許可の方法");
  expect(screen.getByText(/「通勤用」を探す/)).toBeTruthy();
  cleanup();
  api.shelf = null;
  show();
  await press("設定を開く");
  expect(calls.onShowSettings).toHaveBeenCalled();
});

it("処理状況では、失敗を一覧から消せて、保存した作品を開ける", async () => {
  api.lookupPcWork.mockResolvedValue({ id: "w" });
  answers.pc_save_requests = () => Promise.resolve(list({ items: [failed, { ...request, status: "saved", title: "雨のあと" }] }));
  showJobs();
  await screen.findByText("雨のあと");
  await press("作品を開く");
  expect(calls.onOpenDetail).toHaveBeenCalledWith({ id: "w" });
  await press("一覧から消す");
  expect(sent("pc_withdraw_saves")[0].requestIds).toEqual(["f"]);
  await press("進行中");
  expect(screen.getByText("進行中の処理はありません")).toBeTruthy();
});

it("自動保存の様子を一行にする", () => {
  const run = { source: "fanbox", newWorksOnly: true, status: "completed", processed: 3, totals: 9, saved: 2, errors: 0 };
  const summary = (patch: object) => checkSummary(check(patch)).text;
  expect(summary({})).toBe("まだ確認していません");
  expect(summary({ checking: true, last: { startedAt: 1, runs: [run] } })).toBe("確認中 3 / 9");
  expect(summary({ last: { startedAt: 1, runs: [run, run] } })).toBe("4作品を保存しました");
  expect(summary({ last: { startedAt: 1, runs: [run, { ...run, status: "auth_required" }] } })).toBe("FANBOXの接続が切れています");
});

it("受け付けたときだけ早めに知らせを聞き、画面で見た結果は知らせ済みにする", async () => {
  const bridge = { soon: vi.fn(), seen: vi.fn() };
  window.piepAndroidNotices = bridge as unknown as typeof window.piepAndroidNotices;
  try {
    await requestSaves({} as never, [{ source: "pixiv", sourceId: "42" }]);
    expect(bridge.soon).toHaveBeenCalledOnce();
    answers.pc_request_saves = () => Promise.resolve(delivery({ waiting: 1 }));
    await requestSaves({} as never, [{ source: "pixiv", sourceId: "42" }]);
    expect(bridge.soon).toHaveBeenCalledOnce();
    // 終わっていない依頼の時刻は使わない。
    answers.pc_save_requests = () => Promise.resolve(list({ items: [{ ...request, updatedAt: 9 }, failed] }));
    showJobs();
    await waitFor(() => expect(bridge.seen).toHaveBeenCalledWith("saves", 5));
  } finally {
    delete window.piepAndroidNotices;
  }
});
