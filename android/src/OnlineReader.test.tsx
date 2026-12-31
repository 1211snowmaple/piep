import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render as renderPlain, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { OnlineReader } from "./OnlineReader";
import type { PcConnectionStatus, PcWork } from "./pcApi";
import { defaultReaderBehavior } from "./readerPrefs";
import { adoptShelf } from "./shelf";

const api = vi.hoisted(() => ({ invoke: vi.fn(), openEntity: vi.fn(), openTag: vi.fn(), push: vi.fn() }));

function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderPlain(ui, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
}

vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke, isTauri: () => true }));
vi.mock("./appHistory", () => ({ useAppNavigation: () => ({ canBrowseServer: true, openEntity: api.openEntity, openTag: api.openTag, push: api.push }) }));
vi.mock("./FavoriteButton", () => ({ WorkFavoriteButton: () => null }));
// 扉は WorkFront.test.tsx で見る。
vi.mock("./WorkFront", () => ({ WorkFront: () => null }));
vi.mock("./readingSync", () => ({
  refreshReading: async () => {},
  refreshReadingWithin: async () => {},
  shelfReadingFor: () => null,
  recordReading: async () => {},
  sendReading: async () => {},
  currentView: () => ({ kind: "snapshot", id: "saved" }),
}));

afterEach(() => {
  cleanup();
  adoptShelf(null);
  vi.unstubAllGlobals();
});

it("同じ棚の切り替えでは開いた版のまま次のページへ進み、末尾から次に読む作品を探せる", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const scope = { libraryId: "library", subjectId: "reader", syncEpoch: "before", connectionGeneration: 1 };
  const nextScope = { ...scope, syncEpoch: "after" };
  const connect = (current: typeof scope) => adoptShelf({ reachable: true, shelf: { scope: current, readerBundle: true } } as PcConnectionStatus);
  connect(scope);
  const work: PcWork = {
    id: "series-work", source: "pixiv", sourceId: "43", snapshotId: "saved", editId: null, title: "作品", readingScope: scope,
    authorName: "作者", authorId: "7", contentType: "novel", tags: ["冒険"], excerpt: null, textLength: 10, assetCount: 0,
    hasCover: false, currentVersion: 1, edited: false, favorite: false, favoriteGeneration: "1", watching: false,
    seriesTitle: "連載", seriesId: "3", sourceCreatedAt: null, savedAt: "2026-11-18T00:00:00.000Z",
  };
  let unavailable = false;
  api.invoke.mockClear().mockImplementation(async (command: string, args: { scope?: typeof scope; page?: number }) => {
    if (command === "pc_work") return { work, people: [], series: [], versions: [], missingImages: 0, hold: null, notes: [] };
    if (command === "pc_open") {
      if (unavailable) throw new Error("版がありません");
      return { key: args.scope?.syncEpoch, entityId: work.id, view: { kind: "snapshot", id: "saved" }, pageCount: 2, sourcePageStarts: [0, 1], totalPlainTextChars: 10, outline: [] };
    }
    if (command === "pc_page") return { page: args.page, pageCount: 2, html: `<p>本文 ${args.page}</p>` };
    if (command === "pc_work_neighbors") return [{ title: "連載", position: 1, total: 3, previous: null, next: { ...work, id: "next-work", title: "二話" } }];
    if (command === "pc_work_next_reads") return [
      { kind: "author", collection: null, title: "作者", works: [{ work: { ...work, id: "author-work", title: "同じ作者の作品" }, sharedTags: ["タグ"] }] },
      { kind: "similar", collection: null, title: "", works: [{ work: { ...work, id: "similar-work", title: "似た作品", authorName: "別の作者" }, sharedTags: ["灯台", "海"] }] },
    ];
    if (command === "reading_local_put") return null;
    throw new Error(command);
  });
  const reader = <OnlineReader work={work} type={{ fontSize: 16, lineHeight: 1.8, readerWidth: 600, fontFamily: "sans", readerTheme: "white" }} behavior={defaultReaderBehavior} onBack={() => {}} onTypeChange={() => {}} onBehaviorChange={() => {}} />;
  const { rerender } = render(reader);
  await screen.findByText("本文 0");
  expect(screen.queryByRole("region", { name: "次に読む作品" })).toBeNull();
  connect(nextScope);
  rerender(reader);
  expect(screen.getByText("本文 0")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "次のページ" }));
  await screen.findByText("本文 1");
  expect(api.invoke).toHaveBeenCalledWith("pc_open", { scope: nextScope, work: work.id, view: { kind: "snapshot", id: work.snapshotId } });
  expect(api.invoke).toHaveBeenCalledWith("pc_page", { key: "after", page: 1 });
  expect(api.invoke.mock.calls.filter(([command]) => command === "pc_work")).toHaveLength(1);
  fireEvent.click(await screen.findByRole("button", { name: /次の話\s*二話/ }));
  expect(api.push).toHaveBeenCalledWith({ reader: { kind: "online", opening: "body", work: expect.objectContaining({ id: "next-work" }) } });
  fireEvent.click(await screen.findByRole("button", { name: /似た作品\s*別の作者・10字\s*共通：灯台、海/ }));
  expect(api.push).toHaveBeenLastCalledWith({ reader: { kind: "online", opening: "body", work: expect.objectContaining({ id: "similar-work" }) } });
  expect(screen.getByRole("button", { name: /同じ作者の作品\s*10字/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "連載をすべて見る" }));
  fireEvent.click(screen.getByRole("button", { name: "作者の作品をすべて見る" }));
  expect(api.openEntity).toHaveBeenCalledWith("series", "pixiv", "3", "連載");
  expect(api.openEntity).toHaveBeenCalledWith("person", "pixiv", "7", "作者");
  unavailable = true;
  connect({ ...nextScope, syncEpoch: "removed" });
  fireEvent.click(screen.getByRole("button", { name: "前のページ" }));
  await screen.findByRole("button", { name: "最新版を確認" });
  expect(screen.getByText("本文 1")).toBeTruthy();
});

it("作品情報で版を確定してから本文を開き、食い違ったら情報から取り直す", async () => {
  const scope = { libraryId: "library", subjectId: "reader", syncEpoch: "epoch", connectionGeneration: 1 };
  adoptShelf({ reachable: true, shelf: { scope, readerBundle: true } } as PcConnectionStatus);
  const work: PcWork = {
    id: "work", source: "pixiv", sourceId: "42", snapshotId: "older", editId: null, title: "作品", readingScope: scope,
    authorName: "作者", authorId: "7", contentType: "novel", tags: [], excerpt: null, textLength: 10, assetCount: 0,
    hasCover: false, currentVersion: 1, edited: false, favorite: false, favoriteGeneration: "1", watching: false,
    seriesTitle: null, seriesId: null, sourceCreatedAt: null, savedAt: "2026-11-18T00:00:00.000Z",
  };
  const metadata = (snapshotId: string) => ({ work: { ...work, snapshotId }, people: [], series: [], versions: [], missingImages: 0, hold: null, notes: [] });
  let deliverMetadata!: (value: ReturnType<typeof metadata>) => void;
  const first = new Promise<ReturnType<typeof metadata>>((resolve) => { deliverMetadata = resolve; });
  const calls: Array<[string, unknown]> = [];
  let requests = 0;
  let opens = 0;
  api.invoke.mockImplementation(async (command: string, args: unknown) => {
    // 本文を開く順番には関わらない。
    if (command === "pc_work_neighbors" || command === "pc_work_next_reads") return [];
    calls.push([command, args]);
    if (command === "pc_work") return ++requests === 1 ? first : metadata("newest");
    if (command === "pc_open") {
      const id = ++opens === 1 ? "older" : "newest";
      return { key: id, entityId: work.id, view: { kind: "snapshot", id }, pageCount: 1, sourcePageStarts: [0], totalPlainTextChars: 10, outline: [] };
    }
    if (command === "pc_page") return { page: 0, pageCount: 1, html: "<p>一致した本文</p>", totalPlainTextChars: 10, sourcePageStarts: [0] };
    if (command === "reading_local_put") return null;
    throw new Error(command);
  });

  render(<OnlineReader work={work} type={{ fontSize: 16, lineHeight: 1.8, readerWidth: 600, fontFamily: "sans", readerTheme: "white" }} behavior={defaultReaderBehavior} onBack={() => {}} onTypeChange={() => {}} onBehaviorChange={() => {}} />);
  expect(calls.map(([command]) => command)).toEqual(["pc_work"]);
  await act(async () => { deliverMetadata(metadata("current")); });
  await screen.findByText("一致した本文");
  expect(calls.filter(([command]) => command.startsWith("pc_"))).toEqual([
    ["pc_work", { library: scope, work: work.id }],
    ["pc_open", { scope, work: work.id, view: { kind: "snapshot", id: "current" } }],
    ["pc_work", { library: scope, work: work.id }],
    ["pc_open", { scope, work: work.id, view: { kind: "snapshot", id: "newest" } }],
    ["pc_page", { key: "newest", page: 0 }],
  ]);
  await waitFor(() => expect(calls.filter(([command]) => command === "reading_local_put")).toEqual([
    ["reading_local_put", { reading: expect.objectContaining({ snapshotId: "newest", editId: null }) }],
  ]));
});
