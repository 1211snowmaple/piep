import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppFrame } from "@/app/AppFrame";
import { AppRouter } from "@/app/router";
import { WorkspaceProvider } from "@/app/WorkspaceContext";
import { writeReadingPosition } from "@/features/library/readingShelf";
import type { LibraryShelfCounts, SavedSearchRecord } from "@/types/library";
import { usePageAssist } from "@/app/PageAssistContext";
import { AppearanceSection } from "@/features/settings/AppearanceSection";
import { theme } from "@/theme";

const librarySearch = vi.hoisted(() => vi.fn().mockResolvedValue({ items: [] }));
const shelfApi = vi.hoisted(() => ({
  listSavedSearches: vi.fn(),
  upsertSavedSearch: vi.fn(),
  deleteSavedSearch: vi.fn(),
}));
const updateJobApi = vi.hoisted(() => ({
  listUpdateJobsCommand: vi.fn(),
  countSavedDeferredUpdateCandidatesCommand: vi.fn(),
}));

const shelfCounts = vi.hoisted(() => vi.fn());
vi.mock("@/services/savedSearchApi", () => shelfApi);
vi.mock("@/services/shelfHealthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/shelfHealthApi")>()),
  shelfCounts: shelfCounts,
}));
vi.mock("@/features/library/shelf", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/library/shelf")>()),
  searchShelf: librarySearch,
}));
vi.mock("@/services/updateJobApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/updateJobApi")>()),
  listUpdateJobsCommand: updateJobApi.listUpdateJobsCommand,
  countSavedDeferredUpdateCandidatesCommand: updateJobApi.countSavedDeferredUpdateCandidatesCommand,
}));
vi.mock("@/services/dbApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/dbApi")>()),
  isTauriRuntime: () => true,
}));
vi.mock("@/features/search/searchIndexProgress", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/search/searchIndexProgress")>()),
  useSearchIndexProgress: () => null,
}));

const counts: LibraryShelfCounts = { total: 2237, favorite: 84, watched: 7, reading: 3, finished: 0, revised: 5 };

/** レールになるのは広いウィンドウだけで、jsdom は広いと答えることがない。 */
let matchMediaMatches = false;
Object.defineProperty(window, "matchMedia", {
  writable: true,
  configurable: true,
  value: (query: string) => ({
    matches: matchMediaMatches,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }),
});

function saved(overrides: Partial<SavedSearchRecord> = {}): SavedSearchRecord {
  return {
    id: "0196a1b2-0000-7000-8000-000000000001",
    name: "長編ファンタジー",
    query: "tag:ファンタジー",
    paramsJson: "{}",
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
    ...overrides,
  };
}

function renderApp(hash: string, child = <div />) {
  window.location.hash = hash;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MantineProvider theme={theme} env="test">
      <QueryClientProvider client={client}>
        <AppRouter><WorkspaceProvider><AppFrame>{child}</AppFrame></WorkspaceProvider></AppRouter>
      </QueryClientProvider>
    </MantineProvider>,
  );
}

function PageAssistFixture({ onSelect }: { onSelect: () => void }) {
  usePageAssist("test-page-assist", "この画面のAI", [{
    id: "test-action",
    label: "画面の内容をまとめる",
    description: "現在の画面だけを対象にします",
    enabled: true,
    onSelect,
  }]);
  return null;
}

function nav() {
  return within(document.getElementById("app-navigation") as HTMLElement);
}

/** 表示名で指定した、サイドバーの行き先。 */
async function row(label: string | RegExp): Promise<HTMLElement> {
  const text = await nav().findByText(label);
  const element = text.closest(".app-nav__link");
  if (!element) throw new Error(`no sidebar row for ${String(label)}`);
  return element as HTMLElement;
}

/** 保存されている開閉の状態。再起動しても残るのはこれ。 */
function foldState(): Record<string, boolean> {
  try {
    return JSON.parse(window.localStorage.getItem("piep.nav-groups") ?? "{}") as Record<string, boolean>;
  } catch {
    return {};
  }
}

function rows(): HTMLElement[] {
  const root = document.getElementById("app-navigation") as HTMLElement;
  return [...root.querySelectorAll(".app-nav__link")] as HTMLElement[];
}

describe("library sidebar", () => {
  beforeEach(() => {
    window.localStorage.clear();
    shelfCounts.mockResolvedValue(counts);
    shelfApi.listSavedSearches.mockResolvedValue([saved()]);
    updateJobApi.listUpdateJobsCommand.mockResolvedValue([]);
    updateJobApi.countSavedDeferredUpdateCandidatesCommand.mockResolvedValue(4);
  });

  it("hides optional shelves immediately while keeping the current library filter and all works", async () => {
    renderApp("#/library?acquisition=attention", <AppearanceSection colorScheme="light" setColorScheme={vi.fn()} openLists={vi.fn()} />);
    expect(await nav().findByText("要確認")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "要確認" }));
    await waitFor(() => expect(nav().queryByText("要確認")).toBeNull());
    expect(nav().getByText("すべて")).toBeInTheDocument();
    expect(window.location.hash).toContain("acquisition=attention");
    expect(JSON.parse(window.localStorage.getItem("piep.library-sidebar")!)).toHaveProperty("attention", false);
    fireEvent.click(screen.getByRole("checkbox", { name: "要確認" }));
    expect(await nav().findByText("要確認")).toBeInTheDocument();
  });

  it("lists the shelves with their counts instead of a menu of screens", async () => {
    renderApp("#/library");
    expect(await nav().findByText("すべて")).toBeInTheDocument();
    await waitFor(() => expect(nav().getByText("2,237")).toBeInTheDocument());
    expect(nav().getByText("お気に入り")).toBeInTheDocument();
    expect(nav().getByText("84")).toBeInTheDocument();
    expect(nav().getByText("読みかけ")).toBeInTheDocument();
    expect(nav().getByText("改稿あり")).toBeInTheDocument();
  });

  it("marks the shelf that is actually being shown", async () => {
    renderApp("#/library?favorite=1");
    expect(await row("お気に入り")).toHaveAttribute("aria-current", "page");
    expect(await row("すべて")).not.toHaveAttribute("aria-current", "page");
  });

  it("marks no shelf once a search narrows the view", async () => {
    // もう「すべての作品」の一覧ではないので、そう示すと誤りになる。
    renderApp("#/library?q=%E7%89%A9%E8%AA%9E");
    await row("すべて");
    rows().forEach((item) => expect(item).not.toHaveAttribute("aria-current", "page"));
  });

  it("shows saved searches", async () => {
    renderApp("#/library");
    expect(await nav().findByText("長編ファンタジー")).toBeInTheDocument();
  });

  it("says how to get one when there are none", async () => {
    shelfApi.listSavedSearches.mockResolvedValue([]);
    renderApp("#/library");
    expect(await nav().findByText("検索条件を保存すると、ここから開けます。")).toBeInTheDocument();
  });

  it("keeps an overlong saved-search name from stretching the sidebar", async () => {
    shelfApi.listSavedSearches.mockResolvedValue([saved({ name: "あ".repeat(80) })]);
    renderApp("#/library");
    // 切り詰めるのはサイドバーの役目で、名前の役目ではない。どんな長さでも行はあり、押せる。
    expect(await row("あ".repeat(80))).toBeInTheDocument();
  });

  it("carries every section at once rather than swapping them", async () => {
    // アプリでできることは、先に見つけないと使えない操作の裏に隠さない。
    // グループが決めるのは、どこまで開いておくかだけ。
    renderApp("#/library");
    expect(await nav().findByText("すべて")).toBeInTheDocument();
    expect(nav().getByText("ライブラリ")).toBeInTheDocument();
    expect(nav().getByText("保存")).toBeInTheDocument();
    expect(nav().getByText("書き出し")).toBeInTheDocument();
  });

  it("uses native buttons for destinations and folding controls", async () => {
    const user = userEvent.setup();
    renderApp("#/library");

    const home = await nav().findByRole("button", { name: "ホーム" });
    expect(home).toHaveAttribute("type", "button");
    home.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(window.location.hash).toBe("#/"));

    const collect = nav().getByRole("button", { name: "保存" });
    expect(collect).toHaveAttribute("aria-expanded", "false");
    collect.focus();
    await user.keyboard("{Enter}");
    expect(collect).toHaveAttribute("aria-expanded", "true");
  });

  it("unfolds a folded group without navigating anywhere", async () => {
    const user = userEvent.setup();
    renderApp("#/library");
    const heading = (await nav().findByText("保存")).closest(".app-nav__group") as HTMLElement;
    expect(foldState().collect).toBe(false);

    await user.click(heading);

    await waitFor(() => expect(foldState().collect).toBe(true));
    // 折りたたむのは片付けで、移動ではない。
    expect(window.location.hash).toBe("#/library");
  });

  it("remembers which groups were left folded", async () => {
    const user = userEvent.setup();
    const first = renderApp("#/library");
    const heading = (await nav().findByText("書き出し")).closest(".app-nav__group") as HTMLElement;
    await user.click(heading);
    await waitFor(() => expect(foldState().export).toBe(true));
    first.unmount();

    // 開くたびにたたみ直るサイドバーは、使う人と争っているのと同じ。
    renderApp("#/library");
    await nav().findByText("書き出し");
    expect(foldState().export).toBe(true);
  });

  it("uses each service's own mark rather than a generic icon", async () => {
    renderApp("#/save/pixiv");
    expect((await row("pixivから保存")).querySelector(".provider-mark__icon")).toBeTruthy();
    expect((await row("FANBOXから保存")).querySelector(".provider-mark__icon")).toBeTruthy();
  });

  it("keeps activity and settings reachable from every screen", async () => {
    for (const hash of ["#/library", "#/save/pixiv", "#/epub", "#/settings"]) {
      const view = renderApp(hash);
      expect(await nav().findByText("処理状況")).toBeInTheDocument();
      expect(nav().getByText("設定")).toBeInTheDocument();
      view.unmount();
    }
  });

  it("hosts one page-scoped AI entry in the persistent header", async () => {
    const onSelect = vi.fn();
    renderApp("#/library", <PageAssistFixture onSelect={onSelect} />);

    const launcher = await screen.findByRole("button", { name: "この画面のAI" });
    const search = screen.getByRole("button", { name: "検索または移動" });
    expect(search.compareDocumentPosition(launcher) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(launcher).toHaveAttribute("data-placement", "header");
    expect(launcher).toHaveAttribute("data-assist-ready", "true");
    expect(launcher.querySelector("svg")).toHaveAttribute("fill", "none");
    fireEvent.click(launcher);
    fireEvent.click(await screen.findByText("画面の内容をまとめる"));
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it("turns command-palette text into current or saved-revision library search", async () => {
    const user = userEvent.setup();
    Element.prototype.scrollIntoView = vi.fn();
    renderApp("#/library");

    await user.click(await screen.findByRole("button", { name: "検索または移動" }));
    const search = await screen.findByRole("textbox", { name: "ライブラリ全体を検索" });
    await user.type(search, "旧版の合言葉");

    expect(await screen.findByRole("button", { name: /検索結果をすべて表示/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button",{name:"検索方法：標準検索"}));
    await user.click(await screen.findByRole("menuitem",{name:"過去版も含める"}));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: /検索結果をすべて表示/ }));
    await waitFor(() => {
      expect(window.location.hash).toBe(`#/library?q=${encodeURIComponent("旧版の合言葉")}&intent=smart&versions=all`);
    });
  });

  it("fills the header star only when no page AI action is available", async () => {
    renderApp("#/library");
    const launcher = await screen.findByRole("button", { name: "この画面で使えるAI機能" });
    expect(launcher).not.toHaveAttribute("data-assist-ready");
    expect(launcher.querySelector("svg")).toHaveAttribute("fill", "currentColor");
  });

  it("shows real bounded library candidates and opens the chosen work", async () => {
    librarySearch.mockResolvedValueOnce({ items: [{ id: "w-123", source:"pixiv",title: "長い作品の題名", authorName: "省略しない長い作者名",savedAt:"2026-10-30T00:00:00Z",textLength:1234,currentVersion:1 }] });
    const user = userEvent.setup();
    renderApp("#/library");
    await user.click(await screen.findByRole("button", { name: "検索または移動" }));
    await user.type(await screen.findByRole("textbox", { name: "ライブラリ全体を検索" }), "題名");
    await user.click(await screen.findByRole("button", { name: "長い作品の題名 省略しない長い作者名" }));
    expect(librarySearch).toHaveBeenCalledWith(expect.objectContaining({ text: "題名", limit: 6, versionScope: "current" }));
    await waitFor(() => expect(window.location.hash).toBe("#/works/w-123"));
  });

  it("offers the shelves with their counts before anything is typed", async () => {
    const user = userEvent.setup();
    renderApp("#/library");
    await user.click(await screen.findByRole("button", { name: "検索または移動" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText("3作品")).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: /^読了/ }));
    await waitFor(() => expect(window.location.hash).toBe("#/library?shelf=finished"));
  });

  it("reads a found work straight from the results", async () => {
    librarySearch.mockResolvedValueOnce({ items: [{ id: "w-123", source: "pixiv", title: "旧版の題名", authorName: "作者", savedAt: "2026-10-30T00:00:00Z", textLength: 1234, currentVersion: 3, matchedVersion: 2 }] });
    const user = userEvent.setup();
    renderApp("#/library");
    await user.click(await screen.findByRole("button", { name: "検索または移動" }));
    await user.type(await screen.findByRole("textbox", { name: "ライブラリ全体を検索" }), "題名");
    await user.click(await screen.findByRole("button", { name: "旧版の題名を読む" }));
    await waitFor(() => expect(window.location.hash).toBe("#/reader/w-123?version=2"));
  });

  it("keeps typed text when switching from library search to commands", async () => {
    const user = userEvent.setup();
    renderApp("#/library");
    await user.click(await screen.findByRole("button", { name: "検索または移動" }));
    await user.type(await screen.findByRole("textbox", { name: "ライブラリ全体を検索" }), "設定");
    await user.click(screen.getByRole("tab", { name: "画面・操作" }));
    expect(screen.getByRole("textbox", { name: "画面・操作を検索" })).toHaveValue("設定");
    await user.click(screen.getByRole("button", { name: /^設定を開く/ }));
    await waitFor(() => expect(window.location.hash).toBe("#/settings"));
  });

  it("does not open a work or submit a search while Japanese composition is being confirmed", async () => {
    renderApp("#/library");
    fireEvent.click(await screen.findByRole("button", { name: "検索または移動" }));
    const input = await screen.findByRole("textbox", { name: "ライブラリ全体を検索" });
    await waitFor(() => expect(input).toBeVisible());
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "日本語" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", isComposing: true });
    expect(window.location.hash).toBe("#/library");
    expect(input).toBeVisible();
    fireEvent.compositionEnd(input);
  });

  it("counts an automatic backend update in the activity badge", async () => {
    updateJobApi.listUpdateJobsCommand.mockResolvedValue([
      {
        jobId: "automatic-1",
        status: "running",
        scope: "all",
        mode: "check_only",
        totals: 12,
        processed: 3,
        candidateCount: 0,
        savedCount: 0,
        errorCount: 0,
        activeLabel: "更新を確認しています",
        startedAt: "2026-08-29T00:00:00Z",
        updatedAt: "2026-08-29T00:01:00Z",
        finishedAt: null,
      },
    ]);
    renderApp("#/library");

    const activity = await row("処理状況");
    await waitFor(() =>
      expect(within(activity).getByText("1")).toBeInTheDocument(),
    );
  });

  it("navigates to a shelf when it is chosen", async () => {
    renderApp("#/library");
    fireEvent.click(await row("改稿あり"));
    await waitFor(() => expect(window.location.hash).toContain("revised=1"));
  });

  it("opens the searchable attention list from the library sidebar", async () => {
    renderApp("#/library");
    const attention = await row("要確認");
    await waitFor(() => expect(within(attention).getByText("4")).toBeInTheDocument());
    fireEvent.click(attention);
    await waitFor(() => expect(window.location.hash).toContain("/library?acquisition=attention"));
  });

  it("opens a saved search by id rather than by copying its conditions into the link", async () => {
    renderApp("#/library");
    fireEvent.click(await row("長編ファンタジー"));
    await waitFor(() => expect(window.location.hash).toContain("saved=0196a1b2-0000-7000-8000-000000000001"));
  });

  it("still renders when the library cannot be reached", async () => {
    shelfCounts.mockRejectedValue(new Error("database is busy"));
    shelfApi.listSavedSearches.mockRejectedValue(new Error("database is busy"));
    renderApp("#/library");
    // 件数が分からないだけで、棚へは移動できる。
    expect(await nav().findByText("すべて")).toBeInTheDocument();
    expect(nav().queryByText("2,237")).toBeNull();
  });

  it("keeps working with an empty library", async () => {
    shelfCounts.mockResolvedValue({ total: 0, favorite: 0, watched: 0, reading: 0 });
    shelfApi.listSavedSearches.mockResolvedValue([]);
    renderApp("#/library");
    await waitFor(() => expect(nav().getAllByText("0").length).toBeGreaterThan(0));
    // 0 件は伝える価値のある事実。数字の場所が空白なのは違う。
    expect(await row("すべて")).toHaveAttribute("aria-current", "page");
  });

  it("refreshes the persistent reading shelf when the reader records progress", async () => {
    renderApp("#/library");
    await waitFor(() => expect(shelfCounts).toHaveBeenCalledTimes(1));

    writeReadingPosition("0195f1c2-0000-7000-8000-000000000042", null, { page: 2, top: 0 });

    await waitFor(() => expect(shelfCounts).toHaveBeenCalledTimes(2));
  });
});

/**
 * たたんだレールは幅 62px で、ラベルは入らず、保存した検索の一覧ももちろん入らない。
 *
 * jsdom はどの media query にも一致しないと答えるので、そのままではレールにするほど
 * 広いとみなされない。ここでは幅の問い合わせにだけ答え、サイドバーを切り離した複製ではなく
 * 本物の外枠の中でレールを試す。
 */
describe("collapsed rail", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem("piep.nav-railed", "true");
    matchMediaMatches = true;
    shelfCounts.mockResolvedValue(counts);
    shelfApi.listSavedSearches.mockResolvedValue([saved(), saved({ id: "0196a1b2-0000-7000-8000-000000000002", name: "青葉しおり 全作" })]);
  });
  afterEach(() => { matchMediaMatches = false; });

  const renderRail = renderApp;

  it("drops the labels but keeps every shelf reachable and named", async () => {
    renderRail("#/library");
    await waitFor(() => expect(nav().queryByText("すべて")).toBeNull());
    // 名前は支援技術とツールチップのために残る。
    expect(nav().getByLabelText("すべて")).toBeInTheDocument();
    expect(nav().getByLabelText("お気に入り")).toBeInTheDocument();
    expect(nav().getByLabelText("読みかけ")).toBeInTheDocument();
    expect(nav().getByLabelText("改稿あり")).toBeInTheDocument();
  });

  it("keeps every saved search one click away, told apart by its initial", async () => {
    renderRail("#/library");
    // 支援技術とツールチップには名前がそのまま残る。見える印はそれぞれの先頭の 1 文字なので、
    // 同じアイコンが 4 つ並ぶことはない。
    const fantasy = await nav().findByLabelText("長編ファンタジー");
    expect(nav().getByLabelText("青葉しおり 全作")).toBeInTheDocument();
    expect(fantasy.textContent).toBe("長");
    expect(nav().getByLabelText("青葉しおり 全作").textContent).toBe("青");

    fireEvent.click(fantasy);
    await waitFor(() => expect(window.location.hash).toContain("saved=0196a1b2-0000-7000-8000-000000000001"));
  });

  it("shows nothing where the saved searches would be when there are none", async () => {
    shelfApi.listSavedSearches.mockResolvedValue([]);
    renderRail("#/library");
    await waitFor(() => expect(nav().getByLabelText("すべて")).toBeInTheDocument());
    // レールには説明を置く場所がないので、何も言わない。
    expect(nav().queryByText("検索条件を保存すると、ここから開けます。")).toBeNull();
  });

});

