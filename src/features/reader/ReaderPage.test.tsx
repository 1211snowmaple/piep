import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READER_FONTS } from "@shared/readerType";
import { AppRouter } from "@/app/router";
import { getDemoReader } from "@/mocks/demoData";
import type { ReaderContentPage } from "@/types/library";
import ReaderPage from "./ReaderPage";
import { READER_SETTINGS_KEY, READING_FONT_VARIABLE } from "./readingFont";

const dbApi = vi.hoisted(() => ({
  getReaderMetadata: vi.fn(),
  getReaderContentPage: vi.fn(),
  searchReaderContent: vi.fn(),
}));

vi.mock("@/services/dbApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/dbApi")>()),
  isTauriRuntime: () => true,
}));
vi.mock("@/features/reader/readerSource", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/reader/readerSource")>();
  const { readerTestSource } = await import("@/features/reader/readerTestSource");
  return { ...actual, previewReaderSource: (id: string) => readerTestSource(actual.previewReaderSource(id), dbApi) };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function content(page: number, html: string): ReaderContentPage {
  return { page, pageCount: 2, html, plainText: html.replace(/<[^>]+>/g, ""), totalPlainTextChars: 200, sourcePageStarts: [0, 1] };
}

function renderReader() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<MantineProvider><QueryClientProvider client={client}><AppRouter><ReaderPage /></AppRouter></QueryClientProvider></MantineProvider>);
}

describe("ReaderPage position restoration", () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.location.hash = "#/reader/101";
    const demo = getDemoReader("101");
    dbApi.getReaderMetadata.mockResolvedValue({
      download: demo.download,
      versions: demo.versions,
      assetCount: demo.assets.length,
      isEdited: demo.isEdited,
      activeEditRevision: demo.activeEditRevision,
    });
    dbApi.searchReaderContent.mockResolvedValue([]);
  });

  it("保存した書体を本文共通の変数に渡す", async () => {
    dbApi.getReaderContentPage.mockResolvedValue(content(0, "<p>書体を選んだ本文</p>"));
    window.localStorage.setItem(READER_SETTINGS_KEY, JSON.stringify({ font: "serif" }));

    renderReader();
    const prose = await screen.findByText("書体を選んだ本文");
    const paper = prose.closest<HTMLElement>(".reader-paper");
    expect(paper?.style.getPropertyValue(READING_FONT_VARIABLE)).toBe(READER_FONTS.serif.family);
  });

  it("waits for the saved source page and never exposes or persists its placeholder", async () => {
    const pageTwo = deferred<ReaderContentPage>();
    dbApi.getReaderContentPage.mockImplementation((_id: number, _version: number | null, page: number) => (
      page === 0 ? Promise.resolve(content(0, '<a href="https://example.com/old">1ページの古い本文</a>')) : pageTwo.promise
    ));
    window.localStorage.setItem("piep.reader-position.101.current", JSON.stringify({ page: 2, top: 240 }));

    const view = renderReader();
    await waitFor(() => expect(dbApi.getReaderContentPage).toHaveBeenCalledWith(101, null, 1));
    expect(await screen.findByText("読書位置のページを読み込んでいます")).toBeInTheDocument();
    expect(screen.queryByText("1ページの古い本文")).toBeNull();
    expect(screen.getByRole("button", { name: "現在の位置にしおりを挟む" })).toBeDisabled();

    const viewport = view.container.querySelector<HTMLElement>(".reader-scroll .mantine-ScrollArea-viewport");
    expect(viewport).not.toBeNull();
    Object.defineProperties(viewport!, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 400 },
    });
    viewport!.scrollTop = 90;
    fireEvent.scroll(viewport!);
    expect(JSON.parse(window.localStorage.getItem("piep.reader-position.101.current") ?? "null")).toMatchObject({ page: 2, top: 240 });

    await act(async () => { pageTwo.resolve(content(1, "<p>2ページの本文</p>")); });
    await waitFor(() => expect(screen.getByText("2ページの本文")).toBeInTheDocument());
    await waitFor(() => expect(viewport!.scrollTop).toBe(240));
    expect(screen.getByRole("button", { name: "現在の位置にしおりを挟む" })).toBeEnabled();

    viewport!.scrollTop = 360;
    fireEvent.scroll(viewport!);
    // 書き込みは間引いてある（指を滑らせている間に毎回 localStorage を
    // 読み書きすると長い本で引っかかる）。落ち着いてから書かれる。
    //
    // 行の目印（anchor）も一緒に憶える。px だけで憶えていたころは、文字の
    // 大きさを変えた瞬間に読みかけの位置がずれた。
    await waitFor(() => {
      expect(JSON.parse(window.localStorage.getItem("piep.reader-position.101.current") ?? "null")).toMatchObject({ page: 2, top: 360 });
    });
    const stored = JSON.parse(window.localStorage.getItem("piep.reader-position.101.current") ?? "null");
    expect(Number.isSafeInteger(stored.anchor)).toBe(true);
  });

  it("applies a bookmark offset only after its async source page is ready", async () => {
    const pageTwo = deferred<ReaderContentPage>();
    dbApi.getReaderContentPage.mockImplementation((_id: number, _version: number | null, page: number) => (
      page === 0 ? Promise.resolve(content(0, "<p>1ページの本文</p>")) : pageTwo.promise
    ));
    window.localStorage.setItem("piep.bookmarks", JSON.stringify({
      101: [{ id: "page-two", page: 2, top: 240, label: "2ページ · 20%", createdAt: "2026-08-23T00:00:00.000Z" }],
    }));

    const view = renderReader();
    expect(await screen.findByText("1ページの本文")).toBeInTheDocument();
    const viewport = view.container.querySelector<HTMLElement>(".reader-scroll .mantine-ScrollArea-viewport");
    expect(viewport).not.toBeNull();
    Object.defineProperties(viewport!, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 400 },
    });

    fireEvent.click(screen.getByRole("button", { name: "しおり一覧（1件）" }));
    fireEvent.click(await screen.findByRole("button", { name: "2ページ · 20%" }));
    await waitFor(() => expect(dbApi.getReaderContentPage).toHaveBeenCalledWith(101, null, 1));
    expect(viewport!.scrollTop).not.toBe(240);

    await act(async () => { pageTwo.resolve(content(1, "<p>2ページの本文</p>")); });
    await waitFor(() => expect(screen.getByText("2ページの本文")).toBeInTheDocument());
    await waitFor(() => expect(viewport!.scrollTop).toBe(240));
  });

  it("coalesces trackpad scroll events into one progress paint", async () => {
    dbApi.getReaderContentPage.mockResolvedValue({
      ...content(0, "<p>長い本文</p>"),
      pageCount: 1,
      sourcePageStarts: [0],
    });
    const view = renderReader();
    expect(await screen.findByText("長い本文")).toBeInTheDocument();
    const viewport = view.container.querySelector<HTMLElement>(".reader-scroll .mantine-ScrollArea-viewport");
    expect(viewport).not.toBeNull();
    Object.defineProperties(viewport!, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 400 },
    });
    const frames: FrameRequestCallback[] = [];
    const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });

    viewport!.scrollTop = 100;
    fireEvent.scroll(viewport!);
    viewport!.scrollTop = 200;
    fireEvent.scroll(viewport!);
    viewport!.scrollTop = 300;
    fireEvent.scroll(viewport!);

    expect(requestFrame).toHaveBeenCalledTimes(1);
    act(() => frames[0](performance.now()));
    const indicator = screen.getByRole("progressbar", { name: "読書進捗" });
    expect(indicator).toHaveAttribute("aria-valuenow", "50");
    expect(indicator).toHaveStyle({ "--reader-progress-ratio": "0.5" });
    expect(screen.getByRole("button", { name: "本文の先頭へ戻る" })).toHaveAttribute("data-visible");
  });

  /**
   * 探した語のところまで連れて行くこと。
   *
   * 以前はページ番号を返すだけで、押しても本文の頭へ動くだけだった。
   * `[newpage]` の無い作品はページが 1 つしかないので、**押しても何も
   * 起こらなかった**。
   */
  it("marks every hit on the page and moves to the first one", async () => {
    dbApi.getReaderContentPage.mockImplementation(() =>
      Promise.resolve({ ...content(0, "<p>雨の日と雨の夜、そして雨。</p>"), pageCount: 1, sourcePageStarts: [0] }));
    dbApi.searchReaderContent.mockResolvedValue([{ page: 1, snippet: "雨の日と雨の夜", count: 3 }]);

    const view = renderReader();
    expect(await screen.findByText(/雨の日と雨の夜/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "本文内を検索" }));
    fireEvent.change(await screen.findByLabelText("本文内の検索語"), { target: { value: "雨" } });

    const hit = await screen.findByText("3件");
    fireEvent.click(hit.closest("button")!);

    await waitFor(() => expect(view.container.querySelectorAll("mark.reader-hit").length).toBe(3));
    expect(await screen.findByText("1 / 3")).toBeInTheDocument();
    expect(view.container.querySelectorAll(".reader-hit--current").length).toBe(1);

    // 次の一致へ進める。ページ番号だけでは、2件目から先へ行く手立てが無かった。
    fireEvent.click(screen.getByRole("button", { name: "次の一致へ" }));
    expect(await screen.findByText("2 / 3")).toBeInTheDocument();
  });

  it("finds katakana written as hiragana", async () => {
    dbApi.getReaderContentPage.mockImplementation(() =>
      Promise.resolve({ ...content(0, "<p>彼はカタカナで書いた。</p>"), pageCount: 1, sourcePageStarts: [0] }));
    dbApi.searchReaderContent.mockResolvedValue([{ page: 1, snippet: "彼はカタカナで", count: 1 }]);

    const view = renderReader();
    expect(await screen.findByText(/カタカナ/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "本文内を検索" }));
    fireEvent.change(await screen.findByLabelText("本文内の検索語"), { target: { value: "かたかな" } });
    fireEvent.click((await screen.findByText("1件")).closest("button")!);

    await waitFor(() => expect(view.container.querySelectorAll("mark.reader-hit").length).toBe(1));
    expect(view.container.querySelector("mark.reader-hit")?.textContent).toBe("カタカナ");
  });

  it("hides the previous version while history navigation loads another version", async () => {
    const nextVersion = deferred<ReaderContentPage>();
    dbApi.getReaderContentPage.mockImplementation((_id: number, version: number | null) => (
      version === 2 ? nextVersion.promise : Promise.resolve(content(0, '<a href="https://example.com/old">現在版の本文</a>'))
    ));
    renderReader();
    expect(await screen.findByText("現在版の本文")).toBeInTheDocument();

    window.location.hash = "#/reader/101?version=2";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await waitFor(() => expect(dbApi.getReaderContentPage).toHaveBeenCalledWith(101, 2, 0));
    expect(screen.queryByText("現在版の本文")).toBeNull();
    expect(screen.getByText("読書位置のページを読み込んでいます")).toBeInTheDocument();

    await act(async () => { nextVersion.resolve(content(0, "<p>履歴版の本文</p>")); });
    await waitFor(() => expect(screen.getByText("履歴版の本文")).toBeInTheDocument());
  });
});
