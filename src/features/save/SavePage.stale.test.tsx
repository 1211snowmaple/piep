import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppRouter } from "@/app/router";
import type { CandidateList } from "@/services/downloadApi";
import SavePage from "./SavePage";
import { requestListRead, resetSaveDraftsForTest } from "./saveDraft";

const browserApi = vi.hoisted(() => ({
  openEmbeddedBrowser: vi.fn().mockResolvedValue(undefined),
  setEmbeddedBrowserBounds: vi.fn().mockResolvedValue(true),
  setEmbeddedBrowserVisible: vi.fn().mockResolvedValue(true),
  navigateEmbeddedBrowser: vi.fn().mockResolvedValue(undefined),
  getEmbeddedBrowserUrl: vi.fn().mockResolvedValue(null),
  destroyEmbeddedBrowser: vi.fn().mockResolvedValue(undefined),
  goBackEmbeddedBrowser: vi.fn().mockResolvedValue(undefined),
  goForwardEmbeddedBrowser: vi.fn().mockResolvedValue(undefined),
  reloadEmbeddedBrowser: vi.fn().mockResolvedValue(undefined),
  openStandaloneBrowser: vi.fn().mockResolvedValue(false),
  closeStandaloneBrowser: vi.fn().mockResolvedValue(true),
  getStandaloneBrowserUrl: vi.fn().mockResolvedValue(null),
  readBrowserPageWorkCandidates: vi.fn(),
}));
const pixivApi = vi.hoisted(() => ({
  fetchPixivSeriesNovels: vi.fn(),
}));

vi.mock("@/services/browserApi", () => browserApi);
vi.mock("@/services/eventBus", () => ({ subscribeTauriEvent: vi.fn(() => () => undefined) }));
vi.mock("@/services/authApi", () => ({ getConnectionStatus: vi.fn().mockResolvedValue({ pixiv: { name: "利用者", webSession: true }, fanbox: { name: "利用者" } }) }));
vi.mock("@/services/downloadApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/downloadApi")>()),
  ...pixivApi,
}));
vi.mock("@/services/dbApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/dbApi")>()),
  isTauriRuntime: () => true,
  getDownloadBySource: vi.fn().mockResolvedValue(null),
}));

const SERIES = "https://www.pixiv.net/novel/series/1000";
const OTHER = "https://www.pixiv.net/novel/series/2000";
/** 同じシリーズを見たまま、URLだけが動いた形。 */
const SAME_SERIES_DRIFT = "https://www.pixiv.net/en/novel/series/1000?p=2";
const BOOKMARKS = "https://www.pixiv.net/novel/bookmark.php";
const BOOKMARKS_ROUTE = `#/save/pixiv?url=${encodeURIComponent(BOOKMARKS)}`;

function renderSavePage(strict = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = <AppRouter><SavePage /></AppRouter>;
  return render(
    <MantineProvider>
      <QueryClientProvider client={client}>
        {strict ? <StrictMode>{page}</StrictMode> : page}
      </QueryClientProvider>
    </MantineProvider>,
  );
}

async function goTo(url: string) {
  const address = await screen.findByLabelText("ブラウザのアドレス");
  fireEvent.change(address, { target: { value: url } });
  fireEvent.click(screen.getByRole("button", { name: "URLを開く" }));
}

/**
 * 取得したあとにページを移ると、一覧は「さっきのページのもの」になる。
 *
 * これを黄色い帯で割り込ませていたときは、パネルの真ん中に一段生えて全体が
 * 下へずれた。帯は無くし、取り直すよう頼む相手（取得ボタン）と、古くなった
 * もの（一覧）に語らせる。
 */
describe("SavePage stale candidates", () => {
  beforeEach(() => {
    resetSaveDraftsForTest();
    window.location.hash = "#/save/pixiv";
    Object.values(browserApi).forEach((mock) => mock.mockClear());
    browserApi.readBrowserPageWorkCandidates.mockResolvedValue({
      url: BOOKMARKS,
      truncated: false,
      works: [{ sourceId: "1", title: "一覧から読んだ作品", author: "作者", saved: false }],
    });
    pixivApi.fetchPixivSeriesNovels.mockReset().mockResolvedValue({ truncated: false, items: [
      { id: 1, title: "第一話", user: { name: "作者" } },
      { id: 2, title: "第二話", user: { name: "作者" } },
    ] });
  });

  it("同じ取得元の保存画面で URL が変わっても、新しい一覧の読み取り依頼を受ける", async () => {
    renderSavePage();

    requestListRead("pixiv");
    window.location.hash = BOOKMARKS_ROUTE;

    expect(await screen.findByText("一覧から読んだ作品")).toBeInTheDocument();
  });

  it("一覧の読み取り依頼は、引き継いだ大きいウィンドウを使う", async () => {
    browserApi.getStandaloneBrowserUrl.mockResolvedValueOnce(BOOKMARKS);
    requestListRead("pixiv");
    window.location.hash = BOOKMARKS_ROUTE;

    renderSavePage(true);

    await waitFor(() => expect(browserApi.readBrowserPageWorkCandidates).toHaveBeenCalledWith("standalone", "pixiv"));
    expect(await screen.findByText("一覧から読んだ作品")).toBeInTheDocument();
  });

  it("moves the warning onto the controls it concerns instead of a band", async () => {
    renderSavePage();
    await goTo(SERIES);
    fireEvent.click(await screen.findByRole("button", { name: "候補を取得" }));
    expect(await screen.findByText("第一話")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "2件をライブラリに保存" })).toBeEnabled();
    expect(document.querySelector(".candidate-list[data-stale]")).toBeNull();

    await goTo(OTHER);

    // 取り直す先は取得ボタンなので、そこが言う。
    expect(await screen.findByRole("button", { name: "候補を再取得" })).toBeEnabled();
    // 古いのは一覧なので、一覧の見出しに印が付き、中身は退がる。
    expect(screen.getByText("古い")).toBeInTheDocument();
    expect(document.querySelector(".candidate-list[data-stale]")).not.toBeNull();
    // 選んだものは消さない。取り直せば戻ってくる話ではないので。
    expect(screen.getByText("第一話")).toBeInTheDocument();

    // 帯そのものが無い。
    expect(screen.queryByText("ページが変わりました。候補を再取得してください。")).toBeNull();
  });

  /**
   * 目の前に一覧があり、選んであり、どこから取ったかも分かっている。保存を
   * 断る理由がない。取っておいて押させないのは、二度手間を強いるだけだった。
   */
  it("still saves the list it already has after the page moves on", async () => {
    renderSavePage();
    await goTo(SERIES);
    fireEvent.click(await screen.findByRole("button", { name: "候補を取得" }));
    expect(await screen.findByText("第一話")).toBeInTheDocument();

    await goTo(OTHER);

    expect(await screen.findByText("古い")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "2件をライブラリに保存" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "取り直すと保存できます" })).toBeNull();
  });

  /**
   * 取得元はどれもSPAで、同じページを見ているあいだにもURLだけが動く。文字列
   * を突き合わせていたころは、取った直後に「古い」が点いて保存できなくなった。
   */
  it("does not call the list stale while the same page is still open", async () => {
    renderSavePage();
    await goTo(SERIES);
    fireEvent.click(await screen.findByRole("button", { name: "候補を取得" }));
    expect(await screen.findByText("第一話")).toBeInTheDocument();

    await goTo(SAME_SERIES_DRIFT);

    expect(await screen.findByRole("button", { name: "候補を取得" })).toBeEnabled();
    expect(screen.queryByText("古い")).toBeNull();
    expect(document.querySelector(".candidate-list[data-stale]")).toBeNull();
    expect(screen.getByRole("button", { name: "2件をライブラリに保存" })).toBeEnabled();
  });

  it("画面を離れて戻っても候補、選択、取得元を復元する", async () => {
    const page = renderSavePage();
    await goTo(SERIES);
    fireEvent.click(await screen.findByRole("button", { name: "候補を取得" }));
    const first = await screen.findByRole("checkbox", { name: "第一話を保存対象にする" });
    fireEvent.click(first);
    expect(first).not.toBeChecked();

    page.unmount();
    window.location.hash = "#/library";
    window.location.hash = "#/save/pixiv";
    renderSavePage();

    expect(await screen.findByRole("checkbox", { name: "第一話を保存対象にする" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "第二話を保存対象にする" })).toBeChecked();
    expect(screen.getByRole("button", { name: "1件をライブラリに保存" })).toBeEnabled();
    await waitFor(() => expect(screen.getByLabelText("ブラウザのアドレス")).toHaveValue(SERIES));
    expect(pixivApi.fetchPixivSeriesNovels).toHaveBeenCalledTimes(1);
  });

  it("取得に失敗しても先に選んだ候補を失わない", async () => {
    renderSavePage();
    await goTo(SERIES);
    fireEvent.click(await screen.findByRole("button", { name: "候補を取得" }));
    expect(await screen.findByText("第一話")).toBeInTheDocument();
    pixivApi.fetchPixivSeriesNovels.mockRejectedValueOnce(new Error("network"));

    fireEvent.click(screen.getByRole("button", { name: "候補を取得" }));
    await waitFor(() => expect(pixivApi.fetchPixivSeriesNovels).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("checkbox", { name: "第一話を保存対象にする" })).toBeChecked();
    expect(screen.getByRole("button", { name: "2件をライブラリに保存" })).toBeEnabled();
  });

  it("Pixiv と FANBOX の候補を混ぜない", async () => {
    renderSavePage();
    await goTo(SERIES);
    fireEvent.click(await screen.findByRole("button", { name: "候補を取得" }));
    expect(await screen.findByText("第一話")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: /FANBOX/ }));
    await waitFor(() => expect(window.location.hash).toBe("#/save/fanbox"));
    expect(screen.queryByText("第一話")).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: /pixiv/i }));
    await waitFor(() => expect(window.location.hash).toBe("#/save/pixiv"));
    expect(await screen.findByText("第一話")).toBeInTheDocument();
  });

  it("古い取得が遅れて終わっても、新しい画面の候補を上書きしない", async () => {
    let finishOld!: (value: CandidateList<{ id: number; title: string }>) => void;
    pixivApi.fetchPixivSeriesNovels
      .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockResolvedValueOnce({ items: [{ id: 3, title: "新しい候補" }], truncated: false });
    const page = renderSavePage();
    await goTo(SERIES);
    fireEvent.click(await screen.findByRole("button", { name: "候補を取得" }));
    await waitFor(() => expect(pixivApi.fetchPixivSeriesNovels).toHaveBeenCalledTimes(1));

    page.unmount();
    window.location.hash = "#/save/pixiv";
    renderSavePage();
    fireEvent.click(await screen.findByRole("button", { name: "候補を取得" }));
    expect(await screen.findByText("新しい候補")).toBeInTheDocument();

    finishOld({ items: [{ id: 1, title: "古い候補" }], truncated: false });
    await waitFor(() => expect(pixivApi.fetchPixivSeriesNovels).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("古い候補")).toBeNull();
    expect(screen.getByText("新しい候補")).toBeInTheDocument();
  });
});
