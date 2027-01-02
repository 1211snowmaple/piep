import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRouter } from "@/app/router";
import { WorkspaceProvider } from "@/app/WorkspaceContext";
import type { ShelfCard } from "@/services/shelfApi";
import LibraryPage from "./LibraryPage";

const shelfApi = vi.hoisted(() => ({
  shelfStatus: vi.fn(),
  shelfSearch: vi.fn(),
  shelfSetUserState: vi.fn(),
  shelfRemoveWork: vi.fn(),
}));
vi.mock("@/services/shelfApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/shelfApi")>()),
  ...shelfApi,
}));
const health = vi.hoisted(() => ({ shelfFilterFacets: vi.fn(), shelfSearchFilterFacets: vi.fn() }));
vi.mock("@/services/shelfHealthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/shelfHealthApi")>()),
  ...health,
}));
vi.mock("@/services/dbApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/dbApi")>()),
  isTauriRuntime: () => true,
}));
vi.mock("@/store", () => ({ store: { get: vi.fn().mockResolvedValue(null) } }));
// 保存元の選択肢は画面の読み込み時に決まるため、検索契約をこのファイルで差し替える。
vi.mock("@shared/mobileApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@shared/mobileApi")>()),
  SEARCH_SOURCES: ["fanbox"],
}));

function card(index: number): ShelfCard {
  return {
    id: `0195f1c2-0000-7000-8000-00000000000${index}`,
    snapshot_id: `0195f1c2-0000-7000-8000-00000000001${index}`,
    edit_id: null,
    provider: "pixiv",
    external_key: String(index),
    content_type: "novel",
    title: `ライブラリの作品${index}`,
    author_name: "作者",
    saved_at: Date.UTC(2026, 10, index),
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
}

function view() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MantineProvider env="test">
      <QueryClientProvider client={client}>
        <ModalsProvider>
          <AppRouter><WorkspaceProvider><LibraryPage /></WorkspaceProvider></AppRouter>
        </ModalsProvider>
      </QueryClientProvider>
    </MantineProvider>,
  );
}

describe("デスクトップ版ライブラリの作品操作と絞り込み", () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = () => {};
  });
  beforeEach(() => {
    window.location.hash = "#/library";
    shelfApi.shelfStatus.mockResolvedValue({ state: "ready", path: "C:/shelf" });
    shelfApi.shelfSearch.mockResolvedValue({ page: { items: [], next: null, total: 2 }, intent: null, matches: [], cards: [card(1), card(2)] });
    shelfApi.shelfSetUserState.mockResolvedValue({ favorite: true, watching: false, generation: 2 });
    shelfApi.shelfRemoveWork.mockResolvedValue(undefined);
    health.shelfFilterFacets.mockResolvedValue({
      tags: [{ name: "雨", count: 2, sources: [] }],
      authors: [{ name: "作者", count: 2, sources: ["pixiv"] }],
      authorEntities: [],
      series: [],
      contentTypes: [{ name: "novel", count: 2, sources: [] }],
      assetTypes: [],
    });
  });
  afterEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  it("選んだ棚の作品をまとめてお気に入りにする", async () => {
    view();
    fireEvent.click(await screen.findByRole("button", { name: "複数選択" }));
    fireEvent.click(await screen.findByRole("button", { name: /ライブラリの作品1を選択/ }));
    fireEvent.click(await screen.findByRole("button", { name: /ライブラリの作品2を選択/ }));
    expect((await screen.findAllByText("2件")).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "その他" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "お気に入りに追加" }));
    await waitFor(() => expect(shelfApi.shelfSetUserState).toHaveBeenCalledTimes(2));
    expect(shelfApi.shelfSetUserState).toHaveBeenCalledWith(card(1).id, { favorite: true });
  });

  it.each(["#/library?tab=people", "#/library?shelf=favorite", "#/library?shelf=reading"])("%s へ移って戻ると、選んだ件数は残らない", async (place) => {
    view();
    fireEvent.click(await screen.findByRole("button", { name: "複数選択" }));
    fireEvent.click(await screen.findByRole("button", { name: /ライブラリの作品1を選択/ }));
    expect(screen.getByRole("region", { name: "複数選択の操作" })).toHaveTextContent("1件");
    act(() => { window.location.hash = place; });
    await waitFor(() => expect(screen.queryByRole("region", { name: "複数選択の操作" })).toBeNull());
    act(() => { window.location.hash = "#/library"; });
    fireEvent.click(await screen.findByRole("button", { name: "複数選択" }));
    expect(screen.getByRole("region", { name: "複数選択の操作" })).toHaveTextContent("0件");
  });

  it("選んだ作品を確かめてから棚から外す", async () => {
    view();
    fireEvent.click(await screen.findByRole("button", { name: "複数選択" }));
    fireEvent.click(await screen.findByRole("button", { name: /ライブラリの作品2を選択/ }));
    fireEvent.click(screen.getByRole("button", { name: "その他" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "ライブラリから外す" }));
    const dialog = await screen.findByRole("dialog", { name: "選択した作品をライブラリから外しますか？" });
    fireEvent.click(within(dialog).getByRole("button", { name: "外す" }));
    await waitFor(() => expect(shelfApi.shelfRemoveWork).toHaveBeenCalledWith(card(2).id));
  });


  it("絞り込みの選択肢を棚から数える", async () => {
    view();
    fireEvent.click(await screen.findByRole("button", { name: "絞り込み" }));
    await waitFor(() => expect(health.shelfFilterFacets).toHaveBeenCalled());
  });

  it("保存元の選択肢と URL の絞り込みは生成された検索契約に従う", async () => {
    window.location.hash = "#/library?source=pixiv";
    view();
    expect(await screen.findByRole("button", { name: "絞り込み" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /pixiv.*解除/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "絞り込み" }));
    fireEvent.click(await screen.findByRole("tab", { name: "基本" }));
    const sources = within(await screen.findByRole("group", { name: "保存元" }));
    expect(sources.getAllByRole("button").map((button) => button.textContent)).toEqual(["すべて", "FANBOX"]);
  });
});
