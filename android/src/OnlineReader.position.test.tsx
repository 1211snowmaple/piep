import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hasLocalPosition, loadLocalReading, localFinished, localPage, localPosition } from "./localReading";
import { OnlineReader } from "./OnlineReader";
import type { OfflineWork, PcConnectionStatus, PcWork } from "./pcApi";
import { defaultReaderBehavior } from "./readerPrefs";
import { adoptShelf } from "./shelf";

const api = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke, isTauri: () => true }));
vi.mock("./appHistory", () => ({ useAppNavigation: () => ({}) }));
vi.mock("./FavoriteButton", () => ({ WorkFavoriteButton: () => null }));
vi.mock("./WorkFront", () => ({ WorkFront: () => null }));

beforeEach(() => vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
afterEach(() => {
  cleanup();
  adoptShelf(null);
  vi.unstubAllGlobals();
});

const scope = { libraryId: "l", subjectId: "u", syncEpoch: "e", connectionGeneration: 1 };
const work = (id: string): PcWork => ({
  readingScope: scope, id, source: "pixiv", sourceId: "1", title: "作品", authorName: "作者", authorId: "1", contentType: "novel",
  tags: [], excerpt: null, textLength: 100, assetCount: 0, hasCover: false, favorite: false, seriesTitle: null, seriesId: null,
  currentVersion: 1, snapshotId: "s1", edited: false, editId: null, favoriteGeneration: "0", watching: false, sourceCreatedAt: null, savedAt: "2026-11-01T00:00:00Z",
});
/** 3ページ目の途中まで読んだ、端末の記録。 */
const record = (of: PcWork, finished: boolean) => ({
  key: { scope: { libraryId: "l", subjectId: "u" }, workId: of.id }, snapshotId: "s1", editId: null, shelved: true, work: of, page: 2,
  position: { page: 2, top: 300, ratio: 0.5, fontSize: 16, lineHeight: 1.8, readerWidth: 660, fontFamily: "sans", layout: "pages" },
  progress: finished ? 1 : 0.8, finished, readAt: 1_000,
});
const reader = (of: PcWork, saved?: { snapshot: OfflineWork; startPage?: number }) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <OnlineReader work={of} {...saved} type={{ fontSize: 16, lineHeight: 1.8, readerWidth: 660, fontFamily: "sans", readerTheme: "white" }}
      behavior={defaultReaderBehavior} onBack={() => {}} onTypeChange={() => {}} onBehaviorChange={() => {}} />
  </QueryClientProvider>,
);
const settle = () => act(async () => {});

it("端末内の検索から別のページを開いて閉じても、読みかけの位置は変わらない", async () => {
  const mine = work("found");
  const pages: number[] = [];
  api.invoke.mockImplementation(async (command: string, args: { page: number }) => {
    if (command === "reading_local_get") return record(mine, false);
    if (command === "offline_get_outline") return [];
    if (command !== "offline_get_page") return null;
    pages.push(args.page);
    return { page: args.page, pageCount: 3, generation: "g", html: `<p>${args.page}枚目</p>`, readingScope: scope, snapshotId: "s1", editId: null, totalPlainTextChars: 100, sourcePageStarts: [0, 1, 2] };
  });
  await loadLocalReading(mine);
  const snapshot = { work: mine, savedAtMs: 1, pageCount: 3, collections: [], people: [], series: [] } as unknown as OfflineWork;
  const first = reader(mine, { snapshot, startPage: 0 });
  await screen.findByText("0枚目");
  await settle();
  first.unmount();
  expect(localPage(mine)).toBe(2);

  pages.length = 0;
  reader(mine, { snapshot });
  await waitFor(() => expect(pages[0]).toBe(2));
  await settle();
});

it("ほかの端末で読み直した読了作品は、二度目も続きから開く", async () => {
  const mine = work("again");
  const pages: number[] = [];
  adoptShelf({ reachable: true, shelf: { scope, readerBundle: true } } as unknown as PcConnectionStatus);
  const answers: Record<string, unknown> = {
    reading_local_get: record(mine, true),
    pc_reading_get: { work: mine.id, location: { viewKind: "snapshot", viewId: "s1", page: 1, ratioPpm: 500_000 }, finished: false, mine: false, updatedAt: 2_000, generation: "3" },
    pc_work: { work: mine, people: [], series: [], versions: [], missingImages: 0, hold: null, notes: [] },
    pc_open: { key: "k", entityId: mine.id, view: { kind: "snapshot", id: "s1" }, pageCount: 3, sourcePageStarts: [0, 1, 2], totalPlainTextChars: 100, outline: [] },
    pc_work_neighbors: [], pc_work_next_reads: [],
  };
  api.invoke.mockImplementation(async (command: string, args: { page: number }) => {
    if (command !== "pc_page") return answers[command] ?? null;
    pages.push(args.page);
    return { page: args.page, pageCount: 3, html: `<p>${args.page}枚目</p>` };
  });
  await loadLocalReading(mine);
  const first = reader(mine);
  await screen.findByText("1枚目");
  await settle();
  first.unmount();
  expect([localFinished(mine), hasLocalPosition(mine), localPage(mine)]).toEqual([false, true, 1]);

  pages.length = 0;
  reader(mine);
  await waitFor(() => expect(pages[0]).toBe(1));
  await settle();
});

it("挿絵がそろう前から続きの近くに置き、触っても覚えた位置を失わない", async () => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  let height = 1_000;
  const spies = [vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => height), vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => 200)];
  const mine = work("pictures");
  api.invoke.mockImplementation(async (command: string, args: { page: number }) => {
    if (command === "reading_local_get") return record(mine, false);
    if (command === "offline_get_outline") return [];
    if (command === "offline_get_asset") return new Promise(() => {});
    if (command !== "offline_get_page") return null;
    return { page: args.page, pageCount: 3, generation: "g", html: `<img data-asset-id="0" alt="挿絵"><p>${args.page}枚目</p>`, readingScope: scope, snapshotId: "s1", editId: null, totalPlainTextChars: 100, sourcePageStarts: [0, 1, 2] };
  });
  await loadLocalReading(mine);
  const snapshot = { work: mine, savedAtMs: 1, pageCount: 3, collections: [], people: [], series: [] } as unknown as OfflineWork;
  const view = reader(mine, { snapshot });
  const text = await screen.findByText("2枚目");
  const body = text.closest<HTMLElement>(".online-document")!;
  let viewport: HTMLElement = body;
  while (!viewport.scrollTop && viewport.parentElement) viewport = viewport.parentElement;
  expect(viewport.scrollTop).toBe(400);
  height = 2_000;
  act(() => { viewport.dispatchEvent(new Event("piep-asset-change")); });
  expect(viewport.scrollTop).toBe(900);
  // 触ったあとは動かさない。
  fireEvent.pointerDown(viewport);
  height = 3_000;
  act(() => { viewport.dispatchEvent(new Event("piep-asset-change")); });
  expect(viewport.scrollTop).toBe(900);
  view.unmount();
  expect(localPage(mine)).toBe(2);
  expect(localPosition(mine)?.ratio).toBe(0.5);
  for (const spy of spies) spy.mockRestore();
});
