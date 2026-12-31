import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MobileEpub } from "@shared/mobileApi";
import { EpubRow, EpubSheet } from "./EpubSheet";
import { useEpubs } from "./epubs";

const api = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke, isTauri: () => true }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined }));
const shelf = { libraryId: "shelf" };
vi.mock("./shelf", async (original) => ({ ...await original<typeof import("./shelf")>(), connectedShelf: () => shelf, connectedShelfKey: () => "shelf" }));

const book = (patch: Partial<MobileEpub>): MobileEpub => ({ requestId: "b1", kind: "work", targetId: "w", title: "題", template: "pixiv", writingMode: "vertical", shrinkImages: false, status: "ready", done: 1, total: 1, missing: 0, skippedImages: 0, fileName: "題.epub", size: 2048, createdAt: 0, readyUntil: new Date(2027, 0, 5).getTime(), ...patch });
let server: MobileEpub[] = [];
let local: unknown[] = [];
const wrap = (node: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);
const Rows = () => <ul>{useEpubs().map((item) => <EpubRow key={item.requestId} item={item} />)}</ul>;
const calls = (command: string) => api.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

beforeEach(() => {
  localStorage.clear();
  server = [];
  local = [];
  api.invoke.mockReset().mockImplementation(async (command: string, args: { order?: Partial<MobileEpub>; book?: MobileEpub | string }) => {
    if (command === "pc_epubs") return server;
    if (command === "epub_downloaded") return local;
    if (command === "pc_order_epub") return book({ ...args.order, status: "waiting" });
    if (command === "pc_remove_epub") return server = [];
    if (command === "pc_download_epub") { local = [{ requestId: "b1", title: "題", fileName: "題.epub", size: 2048 }]; return null; }
    return null;
  });
});
afterEach(cleanup);

it("選んだ書き出し方で頼み、次もその選び方から始める", async () => {
  const onClose = vi.fn();
  const target = { kind: "work" as const, targetId: "w", title: "題" };
  const { unmount } = wrap(<EpubSheet target={target} onClose={onClose} />);
  fireEvent.click(screen.getByRole("button", { name: "pixiv 小説" }));
  fireEvent.click(screen.getByRole("button", { name: "縦書き" }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "書き出す" })); });
  expect(calls("pc_order_epub")[0]).toMatchObject({ library: shelf, order: { kind: "work", targetId: "w", template: "pixiv", writingMode: "vertical", shrinkImages: true } });
  expect(onClose).toHaveBeenCalledOnce();
  unmount();
  wrap(<EpubSheet target={target} onClose={onClose} />);
  expect(screen.getByRole("button", { name: "縦書き" }).getAttribute("aria-pressed")).toBe("true");
});

it("断られたら、面を閉じずに理由を出す", async () => {
  api.invoke.mockRejectedValue({ code: "too_many_epubs", message: "書き出したEPUBが多すぎます" });
  const onClose = vi.fn();
  wrap(<EpubSheet target={{ kind: "collection", targetId: "c", title: "束" }} onClose={onClose} />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "書き出す" })); });
  expect(screen.getByRole("alert").textContent).toContain("多すぎます");
  expect(onClose).not.toHaveBeenCalled();
});

it("出来た本は期限を添えて受け取り、受け取ると開ける", async () => {
  server = [book({})];
  wrap(<Rows />);
  expect(await screen.findByText("1月5日まで受け取れます")).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "ダウンロード" })); });
  expect(calls("pc_download_epub")).toEqual([{ library: shelf, book: server[0] }]);
  expect(await screen.findByRole("button", { name: "開く" })).toBeTruthy();
});

it("サーバーの期限が過ぎても、受け取った本は開ける", async () => {
  local = [{ requestId: "old", title: "前の本", fileName: "前の本.epub", size: 1024 }];
  const open = vi.fn(() => "started");
  Object.assign(window, { piepAndroidBooks: { open } });
  wrap(<Rows />);
  fireEvent.click(await screen.findByRole("button", { name: "開く" }));
  fireEvent.click(screen.getByRole("button", { name: "ほかのアプリで開く" }));
  expect(open).toHaveBeenCalledWith("old");
});

it("失敗した本は、同じ選び方で書き出し直す。入らなかった作品の数も示す", async () => {
  server = [book({ status: "failed", readyUntil: null }), book({ requestId: "b2", missing: 2 })];
  wrap(<Rows />);
  expect(await screen.findByText("未保存の2作品を除外")).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "書き出し直す" })); });
  expect(calls("pc_order_epub")[0].order).toMatchObject({ targetId: "w", template: "pixiv", writingMode: "vertical", shrinkImages: false });
});
