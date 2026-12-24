// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { OfflineWork, PcWork } from "./pcApi";
import { ReaderContinuation } from "./ReaderContinuation";

const api = vi.hoisted(() => ({ invoke: vi.fn(), push: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke, convertFileSrc: (path: string) => path }));
vi.mock("./appHistory", async (original) => ({ ...await original<typeof import("./appHistory")>(), useAppNavigation: () => ({ canBrowseServer: false, push: api.push }) }));

afterEach(cleanup);

const scope = { libraryId: "library", subjectId: "reader", syncEpoch: "epoch", connectionGeneration: 1 };
const saved = (id: string, title: string, authorId: string, order: number | null) => {
  const work = {
    id, source: "pixiv", sourceId: id, snapshotId: id, editId: null, title, authorName: authorId, authorId, contentType: "novel", tags: [], excerpt: null,
    textLength: 1200, assetCount: 0, hasCover: false, currentVersion: 1, edited: false, favorite: false, favoriteGeneration: "1", seriesTitle: null, seriesId: null,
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
  expect(api.push).toHaveBeenCalledWith({ reader: { kind: "offline", work: expect.objectContaining({ savedAtMs: 1, work: expect.objectContaining({ id: "w3" }) }) as OfflineWork }, detail: null });
  fireEvent.click(screen.getByRole("button", { name: /前の話\s*零話/ }));
  expect(api.push).toHaveBeenLastCalledWith({ reader: { kind: "offline", work: expect.objectContaining({ work: expect.objectContaining({ id: "w0" }) }) }, detail: null });
  // 同じ作者の作品を先に並べる。
  const titles = Array.from(document.querySelectorAll(".reader-candidates strong"), (node) => node.textContent);
  expect(titles).toEqual(["四話", "同じ作者の作品", "別の作品"]);
});
