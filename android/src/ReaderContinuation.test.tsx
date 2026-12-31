// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { OfflineWork, PcConnectionStatus, PcWork } from "./pcApi";
import { ReaderContinuation } from "./ReaderContinuation";
import { adoptShelf } from "./shelf";

const api = vi.hoisted(() => ({ invoke: vi.fn(), push: vi.fn(), openEntity: vi.fn(), online: false }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke, isTauri: () => true, convertFileSrc: (path: string) => path }));
vi.mock("./appHistory", async (original) => ({ ...await original<typeof import("./appHistory")>(), useAppNavigation: () => ({ canBrowseServer: api.online, push: api.push, openEntity: api.openEntity }) }));

afterEach(() => { cleanup(); api.online = false; adoptShelf(null); });

const scope = { libraryId: "library", subjectId: "reader", syncEpoch: "epoch", connectionGeneration: 1 };
const saved = (id: string, title: string, authorId: string, order: number | null) => {
  const work = {
    id, source: "pixiv", sourceId: id, snapshotId: id, editId: null, title, authorName: authorId, authorId, contentType: "novel", tags: [], excerpt: null,
    textLength: 1200, assetCount: 0, hasCover: false, currentVersion: 1, edited: false, favorite: false, favoriteGeneration: "1", watching: false, seriesTitle: null, seriesId: null,
    sourceCreatedAt: null, savedAt: "2026-12-01T00:00:00.000Z",
  };
  return { work, readingScope: scope, savedAtMs: 1, pageCount: 1, series: order === null ? [] : [{ source: "pixiv", key: "s", title: "連載", contentOrder: order }] };
};

it("つながらないときは、端末に保存した次の話とほかの作品を出す", async () => {
  const works = [saved("w1", "一話", "a", 1), saved("w0", "零話", "a", 0), saved("w4", "四話", "a", 4), saved("w3", "三話", "a", 3), saved("x", "別の作品", "b", null), saved("y", "同じ作者の作品", "a", null)];
  api.invoke.mockImplementation(async (command: string) => {
    if (command === "offline_list_works") return works;
    throw new Error(command);
  });
  const work = { ...works[0].work, readingScope: scope } as PcWork;
  render(<QueryClientProvider client={new QueryClient()}><ReaderContinuation work={work} /></QueryClientProvider>);
  // 二話は保存していないので、保存した中でいちばん近い三話を続きとして出す。
  fireEvent.click(await screen.findByRole("button", { name: /次の話\s*三話/ }));
  expect(api.push).toHaveBeenCalledWith({ reader: { kind: "offline", opening: "body", work: expect.objectContaining({ savedAtMs: 1, work: expect.objectContaining({ id: "w3" }) }) as OfflineWork } });
  fireEvent.click(screen.getByRole("button", { name: /前の話\s*零話/ }));
  expect(api.push).toHaveBeenLastCalledWith({ reader: { kind: "offline", opening: "body", work: expect.objectContaining({ work: expect.objectContaining({ id: "w0" }) }) } });
  // 同じ作者の作品を先に並べる。
  const titles = Array.from(document.querySelectorAll(".reader-candidates strong"), (node) => node.textContent);
  expect(titles).toEqual(["四話", "同じ作者の作品", "別の作品"]);
});

it("コレクションとシリーズが同じ名前でも、並びを取り違えない", async () => {
  api.online = true;
  adoptShelf({ reachable: true, shelf: { readerBundle: true, scope } } as unknown as PcConnectionStatus);
  const order = (position: number, total: number, next: string) => ({ title: "連載", position, total, previous: null, next: saved(next, next, "a", null).work });
  api.invoke.mockImplementation(async (command: string) => {
    if (command === "pc_work_neighbors") return [order(1, 5, "番外編"), order(2, 3, "二話")];
    if (command === "pc_work_next_reads") return [];
    throw new Error(command);
  });
  const failed = vi.spyOn(console, "error");
  const work = { ...saved("w1", "一話", "a", 1).work, seriesId: "s", seriesTitle: "連載", readingScope: scope } as PcWork;
  render(<QueryClientProvider client={new QueryClient()}><ReaderContinuation work={work} /></QueryClientProvider>);
  await screen.findByRole("button", { name: /次の話\s*二話/ });
  const [collection, series] = screen.getAllByRole("region", { name: "連載" });
  // 一覧へ移れるのはシリーズの並びだけ。コレクションからシリーズへは移さない。
  expect(within(collection).queryByRole("button", { name: "連載をすべて見る" })).toBeNull();
  fireEvent.click(within(series).getByRole("button", { name: "連載をすべて見る" }));
  expect(api.openEntity).toHaveBeenCalledWith("series", "pixiv", "s", "連載");
  expect(failed).not.toHaveBeenCalled();
});
