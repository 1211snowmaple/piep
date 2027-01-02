import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OnlineReader } from "./OnlineReader";
import type { PcConnectionStatus, PcWork } from "./pcApi";
import { defaultReaderBehavior, type ReaderBehavior } from "./readerPrefs";
import { adoptLocalPosition, localPage } from "./localReading";
import { adoptShelf } from "./shelf";

const api = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("./WorkFront", () => ({ WorkFront: () => null }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke, isTauri: () => true }));
vi.mock("./appHistory", () => ({ useAppNavigation: () => ({ canBrowseServer: true }) }));
vi.mock("./FavoriteButton", () => ({ WorkFavoriteButton: () => null }));
vi.mock("./readingSync", () => ({ refreshReading: async () => {}, refreshReadingWithin: async () => {}, shelfReadingFor: () => null, recordReading: async () => {}, sendReading: async () => {}, currentView: () => ({ kind: "snapshot", id: "s" }) }));

const scope = { libraryId: "library", subjectId: "reader", syncEpoch: "1", connectionGeneration: 1 };
const work = { id: "w", source: "pixiv", sourceId: "1", snapshotId: "s", editId: null, title: "作品", readingScope: scope, authorName: "作者", authorId: "7", contentType: "novel", tags: [], excerpt: null, currentVersion: 1 } as unknown as PcWork;
const pages = ["<p>雨が降る。</p><p>傘を差す。</p>", "<h2>二章</h2><p>アメが止む。</p>"];
let outline: object[];
let failing: boolean;

function open(behavior: Partial<ReaderBehavior> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><OnlineReader work={work} type={{ fontSize: 16, lineHeight: 1.8, readerWidth: 600, fontFamily: "sans", readerTheme: "white" }} behavior={{ ...defaultReaderBehavior, ...behavior }} onBack={() => {}} onTypeChange={() => {}} onBehaviorChange={() => {}} /></QueryClientProvider>);
}
const press = (name: string | RegExp) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
const back = () => act(async () => { (window as Window & { piepAndroidReaderLayerBack?: () => boolean }).piepAndroidReaderLayerBack?.(); });

// 試験用の DOM は字の範囲の位置を測れない。
Range.prototype.getBoundingClientRect = () => new DOMRect();

beforeEach(() => {
  localStorage.clear();
  outline = [{ page: 2, index: 0, title: "二章" }];
  failing = false;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  adoptShelf({ reachable: true, shelf: { scope, readerBundle: true } } as PcConnectionStatus);
  api.invoke.mockReset().mockImplementation(async (command: string, args: { page: number }) => {
    if (command === "pc_work") return { work, people: [], series: [], versions: [], missingImages: 0, hold: null, notes: [] };
    if (command === "pc_open") return { key: "k", entityId: "w", view: { kind: "snapshot", id: "s" }, pageCount: 2, sourcePageStarts: [0, 1], totalPlainTextChars: 20, outline };
    if (command === "pc_page") {
      if (failing && args.page === 1) throw new Error("読めません");
      return { page: args.page, pageCount: 2, html: pages[args.page], sourcePageStarts: [0, 1], totalPlainTextChars: 20 };
    }
    return command.startsWith("pc_work_") ? [] : null;
  });
});
afterEach(() => { cleanup(); adoptShelf(null); vi.unstubAllGlobals(); });

it("一押しでしおりを挟み、取り消しと、同じ所への二度目を扱い、開き直しても戻れる", async () => {
  open();
  await screen.findByText("雨が降る。");
  await press("しおりを挟む");
  expect(screen.getByText("1ページにしおりを挟みました")).toBeTruthy();
  await press("しおりを挟む");
  expect(screen.getByText("ここにはしおりを挟んであります")).toBeTruthy();
  await press("次のページ");
  await screen.findByText("アメが止む。");
  await press("しおりを挟む");
  await press("取り消す");
  await press("しおりを挟む");
  cleanup();
  open();
  await screen.findByRole("button", { name: "しおりを挟む" });
  await press("目次・しおり・検索");
  await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "しおり" })); });
  const sheet = screen.getByRole("dialog", { name: "目次・しおり・検索" });
  expect(within(sheet).getAllByRole("listitem")).toHaveLength(2);
  await act(async () => { fireEvent.click(within(sheet).getAllByRole("button", { name: /のしおりを削除$/ })[0]); });
  await act(async () => { fireEvent.click(within(within(sheet).getByRole("listitem")).getAllByRole("button")[0]); });
  expect(screen.queryByRole("dialog")).toBeNull();
  await screen.findByText("アメが止む。");
});

it("全部のページから探し、かなの違いを越えて見つけた所へ移り、戻るは帯から閉じる", async () => {
  open();
  await screen.findByText("雨が降る。");
  await press("目次・しおり・検索");
  await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "検索" })); });
  const field = screen.getByLabelText("本文内の検索語");
  fireEvent.change(field, { target: { value: "あめ" } });
  await screen.findByText("1件");
  fireEvent.change(field, { target: { value: "。" } });
  await screen.findByText("3件");
  await press(/傘を差す/);
  expect(screen.getByText("2 / 3件")).toBeTruthy();
  await press("次の一致へ");
  await screen.findByText("アメが止む。");
  expect(screen.getByText("3 / 3件")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "次の一致へ" }).disabled).toBe(true);
  await press("目次・しおり・検索");
  await back();
  expect(screen.queryByRole("dialog")).toBeNull();
  await back();
  expect(screen.queryByText("3 / 3件")).toBeNull();
});

it("探せなかったときは、見つからないとは言わずに再試行を出す", async () => {
  outline = [];
  failing = true;
  open();
  await screen.findByText("雨が降る。");
  await press("目次・しおり・検索");
  // 見出しの無い作品では、しおりから開く。
  expect(screen.queryByRole("tab", { name: "目次" })).toBeNull();
  expect(screen.getByText("しおりはまだありません")).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "検索" })); });
  fireEvent.change(screen.getByLabelText("本文内の検索語"), { target: { value: "アメ" } });
  await screen.findByText("本文を検索できませんでした");
  failing = false;
  await press("再試行");
  await waitFor(() => expect(screen.getByText("1件")).toBeTruthy());
});

it("一致を見に移っただけでは読書中の位置を変えず、読み進めたら書き、元の所へも戻れる", async () => {
  adoptLocalPosition(work, { page: 1, ratio: 0 }, 1, 0.5, "cleared");
  open();
  await screen.findByText("アメが止む。");
  await press("目次・しおり・検索");
  await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "検索" })); });
  fireEvent.change(screen.getByLabelText("本文内の検索語"), { target: { value: "傘" } });
  await screen.findByText("1件");
  await press(/傘/);
  await screen.findByText("雨が降る。");
  expect(localPage(work)).toBe(1);
  await press("元の位置に戻る");
  await screen.findByText("アメが止む。");
  expect(screen.queryByRole("button", { name: "元の位置に戻る" })).toBeNull();
  await press("前のページ");
  await screen.findByText("雨が降る。");
  expect(localPage(work)).toBe(0);
});

it("しおりを消したら、面の中の知らせから戻せる", async () => {
  open();
  await screen.findByText("雨が降る。");
  await press("目次・しおり・検索");
  await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "しおり" })); });
  const sheet = within(screen.getByRole("dialog", { name: "目次・しおり・検索" }));
  await act(async () => { fireEvent.click(sheet.getByRole("button", { name: "しおりを挟む" })); });
  await act(async () => { fireEvent.click(sheet.getByRole("button", { name: /のしおりを削除$/ })); });
  expect(sheet.queryByRole("listitem")).toBeNull();
  await act(async () => { fireEvent.click(sheet.getByRole("button", { name: "取り消す" })); });
  expect(sheet.getAllByRole("listitem")).toHaveLength(1);
});
