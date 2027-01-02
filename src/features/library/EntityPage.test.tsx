import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRouter } from "@/app/router";
import { WorkspaceProvider } from "@/app/WorkspaceContext";
import EntityPage from "@/features/library/EntityPage";
import { searchShelf } from "@/features/library/shelf";
import type { ShelfCard, ShelfEntityHead, ShelfSeriesFacet } from "@/services/shelfApi";
import type { FacetCount } from "@/types/library";

const PERSON = "0195f1c2-0000-7000-8000-0000000000a1";
const SERIES = "0195f1c2-0000-7000-8000-0000000000b1";

const api = vi.hoisted(() => ({
  shelfStatus: vi.fn(),
  shelfSearch: vi.fn(),
  shelfDecorations: vi.fn(),
  shelfEntity: vi.fn(),
  shelfEntityTags: vi.fn(),
  shelfPersonSeries: vi.fn(),
  shelfEntityOriginal: vi.fn(),
  shelfEntityCollections: vi.fn(),
  shelfGroupReading: vi.fn(),
}));
const dialogs = vi.hoisted(() => ({ openSingleDialog: vi.fn() }));
const archive = vi.hoisted(() => ({ exportEntityArchive: vi.fn() }));
const watching = vi.hoisted(() => ({ get: vi.fn(), upsert: vi.fn(), check: vi.fn() }));
const refresh = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  convertFileSrc: (path: string, protocol: string) => `http://${protocol}.localhost/${path}`,
}));
vi.mock("@/services/shelfBackupApi", () => ({ shelfExportEntityArchive: archive.exportEntityArchive }));
vi.mock("@/features/updates/startSingleCheck", () => ({ runSingleCheck: watching.check }));

vi.mock("@/services/shelfApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/shelfApi")>()),
  ...api,
}));
vi.mock("@/features/library/shelf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/library/shelf")>();
  return { ...actual, searchShelf: vi.fn(actual.searchShelf) };
});
vi.mock("@/services/dialogApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/dialogApi")>()),
  openSingleDialog: dialogs.openSingleDialog,
}));
vi.mock("@/services/dbApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/dbApi")>()),
  isTauriRuntime: () => true,
  getUpdateTarget: watching.get,
  refreshEntityProfile: refresh,
  upsertUpdateTarget: watching.upsert,
}));

function head(overrides: Partial<ShelfEntityHead> = {}): ShelfEntityHead {
  return {
    id: PERSON,
    kind: "person",
    provider: "pixiv",
    external_key: "aoba",
    name: "青葉しおり",
    description: null,
    links: [],
    icon: null,
    banner: null,
    cover: null,
    is_concluded: null,
    published_content_count: null,
    work_count: 3,
    total_text_length: 0,
    latest_saved_at: null,
    author: null,
    snapshot: null,
    version_number: 1,
    last_checked_at: null,
    last_fetched_at: null,
    versions: [],
    ...overrides,
  };
}

function series(overrides: Partial<ShelfSeriesFacet> = {}): ShelfSeriesFacet {
  return {
    id: SERIES,
    provider: "pixiv",
    external_key: "s1",
    name: "季節の栞",
    work_count: 2,
    cover: null,
    description: null,
    is_concluded: null,
    sample_title: null,
    latest_saved_at: 0,
    latest_published_at: 0,
    latest_updated_at: 0,
    total_text_length: 0,
    total_size: 0,
    total_media: 0,
    total_revisions: 0,
    ...overrides,
  };
}

const SNAPSHOT = "0195f1c2-0000-7000-8000-0000000000c1";
const ICON = "cd".repeat(32);

function savedAuthor(overrides: Partial<ShelfEntityHead> = {}): ShelfEntityHead {
  return head({
    external_key: "77",
    name: "作者一",
    description: "紹介",
    icon: ICON,
    snapshot: SNAPSHOT,
    version_number: 2,
    last_fetched_at: Date.UTC(2026, 0, 2),
    versions: [
      { snapshot: "0195f1c2-0000-7000-8000-0000000000c0", version: 1, saved_at: Date.UTC(2026, 0, 1), text_length: null },
      { snapshot: SNAPSHOT, version: 2, saved_at: Date.UTC(2026, 0, 2), text_length: null },
    ],
    ...overrides,
  });
}

const savedSeries = series({
  name: "続き物",
  is_concluded: true,
  latest_saved_at: Date.UTC(2026, 0, 2),
  latest_published_at: Date.UTC(2026, 0, 1),
  latest_updated_at: Date.UTC(2026, 0, 1),
  total_text_length: 10,
  total_size: 100,
  total_media: 0,
});

const card: ShelfCard = {
  id: "0195f1c2-0000-7000-8000-000000000001",
  snapshot_id: SNAPSHOT,
  edit_id: null,
  provider: "pixiv",
  external_key: "1",
  content_type: "novel",
  title: "題",
  author_name: "作者一",
  saved_at: Date.UTC(2026, 0, 2),
  published_at: null,
  updated_at: null,
  text_length: 5,
  logical_size: 10,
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
};

const tags: FacetCount[] = [
  { name: "ファンタジー", count: 12 },
  { name: "長編", count: 7 },
  { name: "短編", count: 2 },
];

const emptyWorks: Awaited<ReturnType<typeof searchShelf>> = {
  items: [], nextCursor: null, totalEstimate: 0,
  searchMeta: { engine: "shelf", query: null, totalEstimate: 0, indexComplete: true },
  facetsVersion: 0,
};

function renderEntity(
  kind: "person" | "series",
  hash: string,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  window.location.hash = hash;
  return render(
    <MantineProvider>
      <QueryClientProvider client={client}>
        <AppRouter><WorkspaceProvider><div><EntityPage kind={kind} /></div></WorkspaceProvider></AppRouter>
      </QueryClientProvider>
    </MantineProvider>,
  );
}

const renderAuthor = (hash = "#/people/pixiv/aoba") => renderEntity("person", hash);

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
  window.localStorage.clear();
  vi.clearAllMocks();
  api.shelfEntity.mockResolvedValue(head());
  api.shelfEntityTags.mockResolvedValue(tags);
  api.shelfPersonSeries.mockResolvedValue({ items: [series()], next: null, total: 1 });
  api.shelfEntityOriginal.mockResolvedValue(null);
  api.shelfEntityCollections.mockResolvedValue([]);
  vi.mocked(searchShelf).mockReset().mockResolvedValue(emptyWorks);
  dialogs.openSingleDialog.mockReset();
  archive.exportEntityArchive.mockReset();
  watching.get.mockReset().mockResolvedValue(null);
  watching.upsert.mockReset().mockResolvedValue(undefined);
  watching.check.mockReset().mockResolvedValue(undefined);
  refresh.mockReset();
});

afterEach(() => vi.restoreAllMocks());

/** めったに使わない操作は「…」の中。 */
async function openMore() {
  fireEvent.click(await screen.findByRole("button", { name: "その他" }));
}

describe("author page", () => {
  it("does not truncate the primary entity title on its own detail page", async () => {
    api.shelfEntity.mockResolvedValue(head({ name: "催眠アプリに翻弄されるLOビアンたち" }));
    renderAuthor();

    const heading = await screen.findByRole("heading", {
      name: "催眠アプリに翻弄されるLOビアンたち",
    });
    expect(heading).toHaveClass("detail-hero__title");
    expect(heading).not.toHaveClass("line-clamp-2");
    // 右上は取得元への操作だけ。題より先に読ませない。
    const source = screen.getByRole("group", { name: /取得元/ });
    expect(source.closest(".work-hero__toprow")).not.toBeNull();
    expect(heading.compareDocumentPosition(source) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  /**
   * シリーズの件数は、タブを開くまで取りに行っていなかった。数字はその
   * 問い合わせの `total` から出しているので、**開いてから遅れて現れる**。
   * 見出しに出す数字は、見出しが出た時点で揃っていること。
   */
  it("puts the series count on the tab without waiting for the tab to be opened", async () => {
    renderAuthor();
    const seriesTab = await screen.findByRole("tab", { name: /シリーズ/ });
    await waitFor(() => expect(within(seriesTab).getByText("1")).toBeInTheDocument());
  });

  it("shows the tags this author uses, with counts", async () => {
    renderAuthor();
    expect(await screen.findByText("ファンタジー")).toBeInTheDocument();
    expect(screen.getByText("長編")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(api.shelfEntityTags).toHaveBeenCalledWith("person", PERSON);
  });

  it("narrows the works to a tag without leaving the author", async () => {
    renderAuthor();
    fireEvent.click(await screen.findByText("ファンタジー"));

    // タグはアドレスの一部になるので、戻るボタンの後も残り、絞り込んだ作者の表示に
    // リンクできる。
    await waitFor(() => expect(window.location.hash).toContain("tag=%E3%83%95%E3%82%A1%E3%83%B3%E3%82%BF%E3%82%B8%E3%83%BC"));
    await waitFor(() => expect(searchShelf).toHaveBeenCalledWith(
      expect.objectContaining({ tagsInclude: ["ファンタジー"] }),
      { person: PERSON },
    ));
  });

  it("keeps a tag chosen while the search text is still being typed", async () => {
    renderAuthor();
    const tag = await screen.findByText("ファンタジー");
    fireEvent.change(screen.getByRole("textbox", { name: "青葉しおりの作品を検索" }), { target: { value: "目当て" } });
    fireEvent.click(tag);

    await waitFor(() => expect(new URLSearchParams(window.location.hash.split("?")[1]).get("q")).toBe("目当て"));
    expect(new URLSearchParams(window.location.hash.split("?")[1]).getAll("tag")).toEqual(["ファンタジー"]);
  });

  it("uses the complete work ordering vocabulary with both directions", async () => {
    renderAuthor();
    const sort = await screen.findByRole("combobox", { name: "並び順" });
    expect(sort).toHaveAttribute("readonly");
    fireEvent.click(sort);
    expect(await screen.findByRole("option", { name: "容量：小さい順", hidden: true })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "版番号：大きい順", hidden: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "版番号：小さい順", hidden: true }));

    await waitFor(() => expect(window.location.hash).toContain("sort=version"));
    expect(window.location.hash).toContain("order=asc");
    await waitFor(() => expect(searchShelf).toHaveBeenCalledWith(
      expect.objectContaining({ sortBy: "version", sortOrder: "asc" }),
      { person: PERSON },
    ));
  });

  it("defaults an author search to relevance just like the main library", async () => {
    renderAuthor("#/people/pixiv/aoba?q=%E5%AD%A3%E7%AF%80");
    expect(await screen.findByRole("combobox", { name: "並び順" })).toHaveValue("関連度：高い順");
    await waitFor(() => expect(searchShelf).toHaveBeenCalledWith(
      expect.objectContaining({ text: "季節", sortBy: "relevance", sortOrder: "desc" }),
      { person: PERSON },
    ));
  });

  it("lists the author's series and links each one", async () => {
    renderAuthor();
    fireEvent.click(await screen.findByRole("tab", { name: /シリーズ/ }));
    await waitFor(() => expect(window.location.hash).toContain("tab=series"));
    expect(await screen.findByText("季節の栞")).toBeInTheDocument();
    await waitFor(() => expect(api.shelfPersonSeries).toHaveBeenCalledWith(PERSON, {
      query: null,
      sort: "work_count",
      order: "desc",
      offset: 0,
      limit: 60,
    }));
  });

  it("sorts all of an author's series on the shelf in either direction", async () => {
    renderAuthor("#/people/pixiv/aoba?tab=series");
    const sort = await screen.findByRole("combobox", { name: "作者のシリーズの並び順" });
    fireEvent.click(sort);
    expect(await screen.findByRole("option", { name: "合計容量：大きい順", hidden: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "合計容量：小さい順", hidden: true }));

    await waitFor(() => expect(window.location.hash).toContain("series_sort=size"));
    expect(window.location.hash).toContain("series_order=asc");
    await waitFor(() => expect(api.shelfPersonSeries).toHaveBeenCalledWith(PERSON, expect.objectContaining({
      sort: "size",
      order: "asc",
    })));
  });

  it("continues an author's series from where the last page ended instead of stopping at 200", async () => {
    const firstItems = Array.from({ length: 60 }, (_, index) => series({
      id: `0195f1c2-0000-7000-8000-${String(index).padStart(12, "0")}`,
      external_key: `s${index}`,
      name: `保存シリーズ ${index + 1}`,
    }));
    api.shelfPersonSeries.mockImplementation(async (_id: string, params: { offset: number }) => params.offset
      ? { items: [series({ external_key: "s60", name: "続きのシリーズ" })], next: null, total: 61 }
      : { items: firstItems, next: 60, total: 61 });
    renderAuthor();
    fireEvent.click(await screen.findByRole("tab", { name: /シリーズ/ }));

    expect(await screen.findByText("保存シリーズ 1")).toBeInTheDocument();
    expect(screen.queryByText(/最大200件/)).toBeNull();
    // 本番では、ページ送りの sentinel が表示領域に入るとすでに先読みしていることがある。
    // 単体の DOM の試験では、普通は明示の代替が出る。
    const loadMore = screen.queryByRole("button", { name: /さらに読み込む/ });
    if (loadMore) fireEvent.click(loadMore);
    expect(await screen.findByText("続きのシリーズ")).toBeInTheDocument();
    expect(screen.getByText("61 / 61件を表示中")).toBeInTheDocument();
    expect(api.shelfPersonSeries).toHaveBeenLastCalledWith(PERSON, {
      query: null,
      sort: "work_count",
      order: "desc",
      offset: 60,
      limit: 60,
    });
  });

  it("searches all saved series on the shelf, keeps the query in the URL, and names its controls", async () => {
    api.shelfPersonSeries.mockImplementation(async (_id: string, params: { query: string | null }) => params.query === "目当て"
      ? { items: [series({ external_key: "wanted", name: "目当ての長編" })], next: null, total: 1 }
      : { items: [series()], next: null, total: 1 });
    renderAuthor("#/people/pixiv/aoba?tab=series");

    const search = await screen.findByRole("textbox", { name: "この作者のシリーズを検索" });
    expect(screen.getByPlaceholderText("シリーズの名前・説明を検索")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "目当て" } });
    await waitFor(() => expect(window.location.hash).toContain("series_q=%E7%9B%AE%E5%BD%93%E3%81%A6"));
    await waitFor(() => expect(api.shelfPersonSeries).toHaveBeenCalledWith(PERSON, expect.objectContaining({ query: "目当て", offset: 0 })));
    expect(await screen.findByText("目当ての長編")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "シリーズの検索語を消す" })).toHaveAccessibleName();
  });

  it("keeps loaded series visible when the next page cannot be read", async () => {
    api.shelfPersonSeries.mockImplementation(async (_id: string, params: { offset: number }) => {
      if (params.offset) throw new Error("ライブラリが変わりました。先頭から読み直してください");
      return { items: [series()], next: 1, total: 2 };
    });
    renderAuthor("#/people/pixiv/aoba?tab=series");

    expect(await screen.findByText("季節の栞")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /さらに読み込む/ }));
    const alert = await screen.findByRole("alert", { name: "シリーズの続きを読み込めません" });
    expect(alert).toHaveTextContent("表示中のシリーズはそのまま残しています");
    expect(screen.getByText("季節の栞")).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "もう一度試す" })).toBeInTheDocument();
    expect(within(alert).getByRole("button", { name: "先頭から読み直す" })).toBeInTheDocument();
  });

  it("keeps pending series search text when its sort changes before the debounce", async () => {
    renderAuthor("#/people/pixiv/aoba?tab=series");
    const search = await screen.findByRole("textbox", { name: "この作者のシリーズを検索" });
    const sort = screen.getByRole("combobox", { name: "作者のシリーズの並び順" });
    fireEvent.click(sort);
    const option = await screen.findByRole("option", { name: "合計容量：小さい順", hidden: true });
    fireEvent.change(search, { target: { value: "目当て" } });
    fireEvent.click(option);

    expect(search).toHaveValue("目当て");
    const params = new URLSearchParams(window.location.hash.split("?")[1]);
    expect(params.get("series_q")).toBe("目当て");
    expect(params.get("series_sort")).toBe("size");
  });

  it("reports when the archive folder dialog fails", async () => {
    dialogs.openSingleDialog.mockRejectedValueOnce(new Error("folder dialog unavailable"));
    const show = vi.spyOn(notifications, "show");
    try {
      renderAuthor();
      await openMore();
      fireEvent.click(await screen.findByRole("menuitem", { name: "アーカイブを書き出す" }));
      await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({
        color: "red",
        title: "書き出しに失敗しました",
        message: "folder dialog unavailable",
      })));
      expect(dialogs.openSingleDialog).toHaveBeenCalledOnce();
    } finally {
      show.mockRestore();
    }
  });

  it("searches and sorts within the author", async () => {
    renderAuthor();
    const search = await screen.findByLabelText("青葉しおりの作品を検索");
    fireEvent.change(search, { target: { value: "灯台" } });
    await waitFor(() => expect(searchShelf).toHaveBeenCalledWith(
      // 作者の中の本文検索は、ライブラリと同じく関連度順になる。
      expect.objectContaining({ text: "灯台", sortBy: "relevance" }),
      { person: PERSON },
    ));
  });

  it("restores its narrowing from the address", async () => {
    renderAuthor("#/people/pixiv/aoba?q=%E7%81%AF%E5%8F%B0&tag=%E9%95%B7%E7%B7%A8&sort=title");
    await waitFor(() => expect(searchShelf).toHaveBeenCalledWith(
      expect.objectContaining({ text: "灯台", tagsInclude: ["長編"], sortBy: "title", sortOrder: "asc" }),
      { person: PERSON },
    ));
  });

  it("says so when a filter leaves nothing, and offers the way out", async () => {
    renderAuthor("#/people/pixiv/aoba?tag=%E7%9F%AD%E7%B7%A8");
    expect(await screen.findByText("条件に合う作品がありません")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "絞り込みを解除" }));
    await waitFor(() => expect(window.location.hash).not.toContain("tag="));
  });

  it("keeps working for an author with no series and no tags", async () => {
    api.shelfPersonSeries.mockResolvedValue({ items: [], next: null, total: 0 });
    api.shelfEntityTags.mockResolvedValue([]);
    renderAuthor();
    // 空のタグのバーは出さずに何も出さない。シリーズのタブは開ける。
    expect(await screen.findByRole("tab", { name: /作品/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: /シリーズ/ }));
    expect(await screen.findByText("シリーズはありません")).toBeInTheDocument();
  });
});

describe("EntityPage route handling", () => {
  it("accepts a literal percent sign in an already-decoded source key", async () => {
    // ルーターが経路の引数を decode する。もう一度 decode すると、正しい '%' で落ちる。
    api.shelfEntity.mockResolvedValue(head({ external_key: "creator%key" }));
    api.shelfPersonSeries.mockResolvedValue({ items: [], next: null, total: 0 });
    api.shelfEntityTags.mockResolvedValue([]);
    renderAuthor("#/people/pixiv/creator%25key");

    expect(await screen.findByRole("heading", { level: 1 })).toBeInTheDocument();
    expect(api.shelfEntity).toHaveBeenCalledWith("person", "pixiv", "creator%key");
  });
});

describe("series page", () => {
  beforeEach(() => {
    api.shelfEntity.mockResolvedValue(head({ id: SERIES, kind: "series", external_key: "s1", name: "季節の栞", work_count: 2 }));
  });

  /**
   * コレクションへの入口は作者にしか無く、同じ画面で作りが割れていた。
   * 辿る経路が作者かシリーズかの違いしかない。
   */
  it("opens the collections this series belongs to, the same way an author does", async () => {
    api.shelfEntityCollections.mockResolvedValue([{
      id: "0195f1c2-0000-7000-8000-0000000000d1",
      name: "連作のライブラリ",
      description: null,
      ordered: false,
      cover: null,
      cover_image: null,
      cover_mode: "mosaic",
      name_source: "manual",
      track: "manual",
      tiles: [],
      revision: 1,
      member_count: 2,
      available_count: 2,
      total_text_length: 1200,
      created_at: Date.UTC(2026, 7, 1),
      updated_at: Date.UTC(2026, 7, 1),
    }]);
    renderEntity("series", "#/series/pixiv/s1?tab=collections");

    const tab = await screen.findByRole("tab", { name: /コレクション/ });
    expect(within(tab).getByText("1")).toBeInTheDocument();
    expect(api.shelfEntityCollections).toHaveBeenCalledWith("series", SERIES);
    expect(await screen.findByText("連作のライブラリ")).toBeInTheDocument();
    const sort = screen.getByRole("combobox", { name: "コレクションの並び順" });
    fireEvent.click(sort);
    fireEvent.click(await screen.findByRole("option", { name: "合計文字数：少ない順", hidden: true }));
    await waitFor(() => expect(window.location.hash).toContain("collection_sort=length"));
    expect(window.location.hash).toContain("collection_order=asc");
  });

  it("does not ask for author-only data", async () => {
    renderEntity("series", "#/series/pixiv/s1");
    await waitFor(() => expect(searchShelf).toHaveBeenCalledWith(expect.anything(), { series: SERIES }));
    // シリーズにはシリーズの一覧はないが、絞り込む価値のあるタグはある。
    expect(api.shelfPersonSeries).not.toHaveBeenCalled();
    expect(api.shelfEntityTags).toHaveBeenCalledWith("series", SERIES);
    expect(within(document.body).queryByRole("tab", { name: /シリーズ/ })).toBeNull();
  });
});

describe("author and series data from the library API", () => {
  beforeEach(() => {
    // ここでは検索条件が API に渡るところまで確かめるため、本物の検索関数に戻す。
    vi.mocked(searchShelf).mockReset();
    api.shelfStatus.mockResolvedValue({ state: "ready", path: "x" });
    api.shelfEntity.mockResolvedValue(savedAuthor());
    api.shelfEntityTags.mockResolvedValue([{ name: "雨", count: 2 }]);
    api.shelfPersonSeries.mockResolvedValue({ items: [savedSeries], next: null, total: 1 });
    api.shelfEntityOriginal.mockResolvedValue(JSON.stringify({ displayName: "作者一", sampleNovelCount: 4 }));
    api.shelfSearch.mockResolvedValue({ page: { items: [], next: null, total: 1 }, intent: null, matches: [], cards: [card] });
    api.shelfDecorations.mockResolvedValue([]);
    api.shelfEntityCollections.mockResolvedValue([]);
  });

  it("loads the saved author, works, tags, and series", async () => {
    renderEntity("person", "#/people/pixiv/77");
    expect(await screen.findByRole("heading", { name: "作者一" })).toBeInTheDocument();
    expect(api.shelfEntity).toHaveBeenCalledWith("person", "pixiv", "77");
    // 作品はこの作者の棚の ID で絞り、公開日の新しい順。
    await waitFor(() => expect(api.shelfSearch).toHaveBeenCalled());
    const [, query] = api.shelfSearch.mock.calls[0];
    expect(query).toMatchObject({ sort: "published", descending: true, filter: { person: PERSON, series: null } });
    expect(await screen.findByText("雨")).toBeInTheDocument();
    const seriesTab = await screen.findByRole("tab", { name: /シリーズ/ });
    await waitFor(() => expect(within(seriesTab).getByText("1")).toBeInTheDocument());
    expect(api.shelfPersonSeries).toHaveBeenCalledWith(PERSON, expect.objectContaining({ sort: "work_count", offset: 0 }));
    // 画像は棚のファイルの識別子から。
    expect(document.querySelector(`img[src="http://piep-library.localhost/${ICON}"]`)).not.toBeNull();
  });

  it("writes the author's archive from the shelf", async () => {
    const show = vi.spyOn(notifications, "show");
    dialogs.openSingleDialog.mockResolvedValue("D:/archives");
    archive.exportEntityArchive.mockResolvedValue({ path: "D:/archives/作者一", works: 3 });
    renderEntity("person", "#/people/pixiv/77");
    await screen.findByRole("heading", { name: "作者一" });
    await openMore();
    fireEvent.click(await screen.findByRole("menuitem", { name: "アーカイブを書き出す" }));
    await waitFor(() => expect(archive.exportEntityArchive).toHaveBeenCalledWith("person", "pixiv", "77", "D:/archives", "作者一"));
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: "3作品を書き出しました", message: "D:/archives/作者一" })));
  });


  it("passes the full archive name to the backend", async () => {
    const name = `CON/${"📚".repeat(80)}`;
    api.shelfEntity.mockResolvedValue(savedAuthor({ name }));
    dialogs.openSingleDialog.mockResolvedValue("D:/archives");
    archive.exportEntityArchive.mockResolvedValue({ path: "D:/archives/書き出し", works: 1 });
    renderEntity("person", "#/people/pixiv/77");
    await screen.findByRole("heading", { name });
    await openMore();
    fireEvent.click(await screen.findByRole("menuitem", { name: "アーカイブを書き出す" }));
    await waitFor(() => expect(archive.exportEntityArchive).toHaveBeenCalledWith("person", "pixiv", "77", "D:/archives", name));
  });

  it.each(["person", "series"] as const)("changes watching and starts a one-off check for a saved %s", async (kind) => {
    const sourceKey = kind === "person" ? "77" : "55";
    const name = kind === "person" ? "作者一" : "シリーズ";
    const targetType = kind === "person" ? "author" : "series";
    api.shelfStatus.mockResolvedValue({ state: "ready", path: "x" });
    api.shelfEntity.mockResolvedValue(savedAuthor({ id: kind === "person" ? PERSON : SERIES, kind, name, external_key: sourceKey }));
    watching.get.mockResolvedValue({ id: PERSON, enabled: true, watchGeneration: 1 });
    watching.upsert.mockImplementation(async () => { watching.get.mockResolvedValue({ id: PERSON, enabled: false, watchGeneration: 2 }); });
    renderEntity(kind, kind === "person" ? "#/people/pixiv/77" : "#/series/pixiv/55");
    const toggle = await screen.findByRole("switch", { name: "新作と改稿の監視" });
    await waitFor(() => expect(toggle).toBeChecked());
    expect(watching.get).toHaveBeenCalledWith(targetType, "pixiv", sourceKey);
    fireEvent.click(toggle);
    await waitFor(() => expect(watching.upsert).toHaveBeenCalledWith({ targetType, source: "pixiv", sourceKey, displayName: name, enabled: false, metadataJson: null }));
    await waitFor(() => { expect(toggle).toBeEnabled(); expect(toggle).not.toBeChecked(); });
    fireEvent.click(screen.getByRole("button", { name: kind === "person" ? "いま新作・改稿を確認" : "いま新作を確認" }));
    await waitFor(() => expect(watching.check).toHaveBeenCalledWith({ kind: targetType, source: "pixiv", sourceKey, label: name }, expect.any(Function)));
  });

  it("reads the saved watch state despite a legacy cache entry", async () => {
    api.shelfStatus.mockResolvedValue({ state: "ready", path: "x" });
    watching.get.mockResolvedValue({ id: PERSON, enabled: true, watchGeneration: 1 });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["update-targets", "person", "pixiv", "77", "legacy"], { id: 7, enabled: false });
    renderEntity("person", "#/people/pixiv/77", client);
    await waitFor(() => expect(screen.getByRole("switch", { name: "新作と改稿の監視" })).toBeChecked());
    expect(watching.get).toHaveBeenCalledWith("author", "pixiv", "77");
  });

  it("keeps the saved watch state when the library refuses a change", async () => {
    api.shelfStatus.mockResolvedValue({ state: "ready", path: "x" });
    watching.get.mockResolvedValue({ id: PERSON, enabled: true, watchGeneration: 1 });
    watching.upsert.mockRejectedValue(new Error("競合"));
    renderEntity("person", "#/people/pixiv/77");
    const toggle = await screen.findByRole("switch", { name: "新作と改稿の監視" });
    await waitFor(() => expect(toggle).toBeChecked());
    fireEvent.click(toggle);
    await waitFor(() => expect(watching.upsert).toHaveBeenCalled());
    await waitFor(() => { expect(toggle).toBeEnabled(); expect(toggle).toBeChecked(); });
  });

  it("refreshes and reloads the saved profile and its original response", async () => {
    api.shelfStatus.mockResolvedValue({ state: "ready", path: "x" });
    refresh.mockImplementation(async () => {
      api.shelfEntity.mockResolvedValue(savedAuthor({ name: "更新した作者", last_checked_at: Date.UTC(2026, 0, 3) }));
      api.shelfEntityOriginal.mockResolvedValue(JSON.stringify({ displayName: "更新した作者" }));
      return {};
    });
    renderEntity("person", "#/people/pixiv/77");
    await screen.findByRole("heading", { name: "作者一" });
    await openMore();
    const button = await screen.findByRole("menuitem", { name: "プロフィールを取り直す" });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ entityType: "person", source: "pixiv", sourceKey: "77", force: true })));
    expect(await screen.findByRole("heading", { name: "更新した作者" })).toBeInTheDocument();
    await waitFor(() => expect(api.shelfEntityOriginal.mock.calls.length).toBeGreaterThan(1));
  });

  it("lists the collections holding the author's works and opens them by their shelf id", async () => {
    api.shelfEntityCollections.mockResolvedValue([{
      id: "0195f1c2-0000-7000-8000-0000000000d1",
      name: "雨のコレクション",
      description: null,
      ordered: true,
      cover: null,
      cover_image: null,
      cover_mode: "mosaic",
      name_source: "manual",
      track: "manual",
      tiles: [{ provider: "pixiv", external_key: "1", title: "題", author_name: "作者一", cover: ICON }],
      revision: 1,
      member_count: 3,
      available_count: 2,
      total_text_length: 1200,
      created_at: Date.UTC(2026, 0, 1),
      updated_at: Date.UTC(2026, 0, 4),
    }]);
    renderEntity("person", "#/people/pixiv/77?tab=collections");
    const tab = await screen.findByRole("tab", { name: /コレクション/ });
    expect(within(tab).getByText("1")).toBeInTheDocument();
    expect(await screen.findByText("雨のコレクション")).toBeInTheDocument();
    expect(screen.getByText("未保存 1")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /雨のコレクション/ })).toHaveAttribute("href", "#/collections/0195f1c2-0000-7000-8000-0000000000d1");
    // 表紙のマスは棚のファイルの識別子から。
    expect(document.querySelector(`img[src="http://piep-library.localhost/${ICON}"]`)).not.toBeNull();
  });

  it("shows the profile's versions and the response that made the current one", async () => {
    renderEntity("person", "#/people/pixiv/77?tab=history");
    expect(await screen.findByText("第2版")).toBeInTheDocument();
    expect(screen.getByText("第1版")).toBeInTheDocument();
    // 版ごとの大きさは棚に無いので出さない。
    expect(screen.queryByText(/ B$|KB|MB/)).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "保存データ" }));
    expect(await screen.findByText("4件")).toBeInTheDocument();
    expect(api.shelfEntityOriginal).toHaveBeenCalledWith(PERSON, SNAPSHOT);
    expect(await screen.findByText(/sampleNovelCount/)).toBeInTheDocument();
  });

  it("opens a numbered page of the author's works by its position", async () => {
    localStorage.setItem("piep.paging-mode.entity", JSON.stringify("pages"));
    renderEntity("person", "#/people/pixiv/77?page=2");
    await waitFor(() => expect(api.shelfSearch).toHaveBeenCalled());
    const [, query] = api.shelfSearch.mock.calls[0];
    expect(query.offset).toBeGreaterThan(0);
    expect(screen.queryByText(/ページ番号で移動できません/)).toBeNull();
  });

  it("selects works on the author page and leaves the selection when the tab changes", async () => {
    renderEntity("person", "#/people/pixiv/77");
    fireEvent.click(await screen.findByRole("button", { name: "複数選択" }));
    expect(await screen.findByRole("region", { name: "複数選択の操作" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "保存データ" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "複数選択の操作" })).toBeNull());
  });

  it("orders a series in its own order and shows what is missing", async () => {
    api.shelfEntity.mockResolvedValue(savedAuthor({
      id: SERIES, kind: "series", external_key: "s1", name: "続き物", icon: null,
      cover: ICON, is_concluded: true, published_content_count: 5, work_count: 3,
      author: { name: "作者一", provider: "pixiv", external_key: "77", icon: null },
    }));
    api.shelfGroupReading.mockResolvedValue({
      total: 3, finished: 1,
      next: { ...card, id: "0195f1c2-0000-7000-8000-0000000000e2", title: "続き物 二", progress: { page: 1, pages: 1, ratio: 0.38 }, position: 2, readAt: Date.now() },
    });
    renderEntity("series", "#/series/pixiv/s1");
    expect(await screen.findByRole("heading", { name: "続き物" })).toBeInTheDocument();
    expect(screen.getByText("手元 3話 / 取得元 5話")).toBeInTheDocument();
    expect(screen.getByText("未保存 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "作者 作者一を開く" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "未保存の2話を保存" })).toBeInTheDocument();
    expect(await screen.findByText(/^38%/)).toBeInTheDocument();
    await waitFor(() => expect(api.shelfSearch).toHaveBeenCalled());
    const [, query] = api.shelfSearch.mock.calls[0];
    expect(query).toMatchObject({ sort: "series_order", descending: false, filter: { series: SERIES, person: null } });
    expect(api.shelfPersonSeries).not.toHaveBeenCalled();
    expect(document.querySelector(`img[src="http://piep-library.localhost/${ICON}"]`)).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "続きを読む" }));
    expect(window.location.hash).toBe("#/reader/0195f1c2-0000-7000-8000-0000000000e2");
  });

  it("shows a message when the author is missing from the library", async () => {
    api.shelfEntity.mockResolvedValue(null);
    renderEntity("person", "#/people/pixiv/missing");
    expect(await screen.findByText("ライブラリにこの作者はいません")).toBeInTheDocument();
  });

});
