import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PcWork } from "./pcApi";
import { imagesInPage, WorkImages } from "./WorkImages";

const api = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke, isTauri: () => true, convertFileSrc: (path: string) => `/${path}` }));
vi.mock("./shelf", async (original) => ({ ...await original<typeof import("./shelf")>(), connectedShelf: () => ({ libraryId: "shelf" }), connectedShelfKey: () => "shelf", openShelfWork: async () => ({ key: "k" }) }));

const pages = ['<p>a<img data-asset-id="3"><img data-asset-id="1"></p>', '<img data-asset-id="1"><img data-asset-id="x"><img src="y"><img data-asset-id="0">'];
const onClose = vi.fn();
const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><WorkImages work={{ id: "w", snapshotId: "s", editId: null } as PcWork} offline={false} onClose={onClose} /></QueryClientProvider>);
const back = () => act(async () => { (window as Window & { piepAndroidLayerBack?: () => boolean }).piepAndroidLayerBack?.(); });

beforeEach(() => {
  onClose.mockReset();
  Element.prototype.scrollTo = vi.fn() as never;
  api.invoke.mockReset().mockImplementation(async (_: string, { page }: { page: number }) => ({ page, pageCount: 2, html: pages[page] }));
});
afterEach(cleanup);

it("本文に出てくる順に、同じ画像は一度だけ並べる", async () => {
  expect(imagesInPage(pages[1])).toEqual([1, 0]);
  show();
  expect(await screen.findByRole("dialog", { name: "画像 3枚" })).toBeTruthy();
  await act(async () => {});
  expect([...document.querySelectorAll(".image-grid img")].map((image) => image.getAttribute("src"))).toEqual(["/shelf-page/k/3", "/shelf-page/k/1", "/shelf-page/k/0"]);
  fireEvent.error(document.querySelector(".image-grid img")!);
  expect(screen.getByRole("img", { name: "画像を読み込めません" })).toBeTruthy();
});

it("戻ると Escape は、大きい画像から閉じる", async () => {
  show();
  await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "画像2を開く" })); });
  expect(screen.getByRole("dialog", { name: "画像" })).toBeTruthy();
  expect(screen.getByText("2 / 3")).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "画像" })).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "画像1を開く" }));
  await back();
  expect(onClose).not.toHaveBeenCalled();
  await back();
  expect(onClose).toHaveBeenCalledOnce();
});

it("読めなければ、画像が無いとは言わずに再試行を出す", async () => {
  api.invoke.mockRejectedValue({ message: "接続できません" });
  show();
  expect(await screen.findByRole("button", { name: "再試行" })).toBeTruthy();
});
