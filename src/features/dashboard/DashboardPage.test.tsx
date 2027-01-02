import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRouter } from "@/app/router";
import { WorkspaceProvider } from "@/app/WorkspaceContext";
import type { ShelfCard } from "@/services/shelfApi";
import type { DashboardCounts } from "@/types/library";
import DashboardPage from "./DashboardPage";

const shelfApi = vi.hoisted(() => ({ shelfStatus: vi.fn(), shelfSearch: vi.fn(), shelfContinueReading: vi.fn() }));
vi.mock("@/services/shelfApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/shelfApi")>()),
  ...shelfApi,
}));
const health = vi.hoisted(() => ({ shelfDashboard: vi.fn(), shelfSearchIndexStatus: vi.fn(), shelfCounts: vi.fn() }));
vi.mock("@/services/shelfHealthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/shelfHealthApi")>()),
  ...health,
}));
vi.mock("@/services/dbApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/dbApi")>()),
  isTauriRuntime: () => true,
}));
const connections = vi.hoisted(() => ({ getConnectionStatus: vi.fn() }));
vi.mock("@/services/authApi", () => connections);
const server = vi.hoisted(() => ({ serverStatus: vi.fn() }));
vi.mock("@/services/serverApi", () => server);
vi.mock("@/services/updateJobApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/updateJobApi")>()),
  countSavedDeferredUpdateCandidatesCommand: vi.fn().mockResolvedValue(31),
}));
const jobs = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("@/features/updates/updateJobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/updates/updateJobs")>()),
  useUpdateJobSummaries: () => jobs.list,
}));

const disconnected = {
  remote: null, connectionIssue: null, autoSend: false, hasUnsentChanges: false, autoSendWait: null,
  send: { running: false }, lastSend: { finishedAt: null, error: null }, lastReceived: { at: null, saved: 0, conflicts: 0, error: null }, notices: false,
};

const card: ShelfCard = {
  id: "0195f1c2-0000-7000-8000-000000000001",
  snapshot_id: "0195f1c2-0000-7000-8000-000000000011",
  edit_id: null,
  provider: "pixiv",
  external_key: "1",
  content_type: "novel",
  title: "ライブラリの作品",
  author_name: "作者",
  saved_at: Date.UTC(2026, 10, 1),
  published_at: null,
  updated_at: null,
  text_length: 10,
  logical_size: 100,
  media_count: 0,
  version_number: 1,
  favorite: false,
  watching: false,
  revised: false,
  image_count: 0,
  file_count: 0,
  excerpt: null,
  tags: [],
  cover: null,
  series_title: null,
  series_position: null,
  coverFile: null,
} as unknown as ShelfCard;

const summary: DashboardCounts = {
  stats: { totalWorks: 27, pixivCount: 20, fanboxCount: 7, totalAssets: 3, totalSizeBytes: 1024 },
  favoriteCount: 4,
  watchedCount: 0,
  updateTargetCount: 5,
  indexedCount: 27,
  pendingIndexCount: 0,
  topTags: [{ name: "雨", count: 9, sources: [] }],
  topAuthors: [],
  sourceBreakdown: [{ source: "pixiv", count: 20, totalSizeBytes: 1000 }],
  monthlySaves: [],
};

describe("DashboardPage", () => {
  beforeEach(() => {
    shelfApi.shelfStatus.mockResolvedValue({ state: "ready", path: "C:/shelf" });
    shelfApi.shelfSearch.mockResolvedValue({ page: { items: [], next: null, total: 1 }, intent: null, matches: [], cards: [card] });
    shelfApi.shelfContinueReading.mockResolvedValue([]);
    health.shelfDashboard.mockResolvedValue(summary);
    health.shelfCounts.mockResolvedValue({ total: 27, favorite: 4, watched: 0, reading: 12, revised: 0 });
    connections.getConnectionStatus.mockResolvedValue({ pixiv: { name: "利用者", webSession: true }, fanbox: { name: "利用者" } });
    server.serverStatus.mockResolvedValue(disconnected);
    jobs.list = [];
    health.shelfSearchIndexStatus.mockResolvedValue({ totalWorks: 27, indexedWorks: 27, pendingWorks: 0, isComplete: true, phase: "ready", semanticIndexedChunks: 0, semanticIndexedWorks: 0, semanticPendingWorks: 0, semanticEnabled: false, semanticModelReady: false, embeddingProvider: "cpu", gpuEnabled: false });
  });
  afterEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  function renderHome() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MantineProvider env="test">
        <QueryClientProvider client={client}>
          <AppRouter><WorkspaceProvider><DashboardPage /></WorkspaceProvider></AppRouter>
        </QueryClientProvider>
      </MantineProvider>,
    );
  }
  const openStatus = async (name: string) => {
    fireEvent.click(await screen.findByRole("button", { name }));
    return screen.findAllByRole("listitem");
  };

  it("数も最近の保存も棚から出す", async () => {
    renderHome();
    expect((await screen.findAllByText("ライブラリの作品")).length).toBeGreaterThan(0);
    expect(screen.getByText("27")).toBeTruthy();
    const [, query] = shelfApi.shelfSearch.mock.calls[0];
    expect(query).toMatchObject({ sort: "saved", descending: true });
    // 読書中が無ければ、見出しも出さない。
    expect(screen.queryByRole("heading", { name: "読書中" })).toBeNull();
  });

  it("よく使うタグは、置き場の幅と高さに入る数だけ出す", async () => {
    health.shelfDashboard.mockResolvedValue({ ...summary, topTags: Array.from({ length: 60 }, (_, index) => ({ name: `タグ${index}`, count: 60 - index, sources: [] })) });
    const size = (name: "clientWidth" | "clientHeight", value: number) => vi.spyOn(HTMLElement.prototype, name, "get")
      .mockImplementation(function (this: HTMLElement) { return this.classList.contains("dashboard-tags") ? value : 0; });
    const width = size("clientWidth", 545);
    const height = size("clientHeight", 300);
    try {
      renderHome();
      await screen.findByText("タグ0");
      // 4 列 × 8 行。
      expect(document.querySelectorAll(".dashboard-tag")).toHaveLength(32);
    } finally { width.mockRestore(); height.mockRestore(); }
  });

  it("読書中は続きの場所を、読み終えた話の次の話は長さを出す", async () => {
    const part = { ...card, id: "0195f1c2-0000-7000-8000-000000000002", title: "長い話 第四話", series_title: "長い話" };
    const fresh = { ...card, id: "0195f1c2-0000-7000-8000-000000000003", title: "次に読む話", text_length: 12_033 };
    shelfApi.shelfContinueReading.mockResolvedValue([
      { ...part, progress: { page: 4, pages: 9, ratio: 0.42 }, readAt: Date.now(), nextEpisode: false },
      { ...fresh, progress: null, readAt: Date.now(), nextEpisode: true },
    ]);
    renderHome();
    expect(await screen.findByText(/4 \/ 9ページ/)).toBeTruthy();
    expect(screen.getByText("第四話")).toBeTruthy();
    expect(screen.getByText(/12,033字/)).toBeTruthy();
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /12作品をすべて表示/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "長い話 第四話：続きを読む" }));
    expect(window.location.hash).toBe(`#/reader/${part.id}`);
  });

  it("状態は、困りごとが無ければ一行で済ませ、内訳は押したときに出す", async () => {
    renderHome();
    const rows = await openStatus("状態：問題なし");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("pixiv 接続済み・FANBOX 接続済み"),
      expect.stringContaining("まだ確認していません"),
      expect.stringContaining("全文検索は最新です"),
      expect.stringContaining("31作品"),
    ]);
  });

  it("困りごとは数で知らせ、内訳の先頭に並べる", async () => {
    server.serverStatus.mockResolvedValue({ ...disconnected, remote: { url: "https://example.test" }, lastSend: { finishedAt: null, error: "応答がありません" } });
    jobs.list = [{ status: "auth_required", finishedAt: null }];
    renderHome();
    const rows = await openStatus("状態：問題 2件");
    expect(rows[0].textContent).toContain("ログインが切れて止まっています");
    expect(rows[1].textContent).toContain("応答がありません");
  });

  it("つないでいない取得元は問題と数えず、設定への道を出す", async () => {
    connections.getConnectionStatus.mockResolvedValue({ pixiv: { name: "利用者", webSession: true }, fanbox: null });
    renderHome();
    await openStatus("状態：問題なし");
    fireEvent.click(screen.getByRole("button", { name: "アカウント：設定" }));
    expect(window.location.hash).toBe("#/settings");
  });

  it("棚を読めなくても、保存の欄と状態は同じ所に残る", async () => {
    health.shelfDashboard.mockRejectedValue(new Error("ライブラリを開けません"));
    renderHome();
    expect(await screen.findByText(/ライブラリを開けません/)).toBeTruthy();
    expect(screen.getByLabelText("保存するページのURL")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^状態：/ })).toBeTruthy();
  });
});
