import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READER_FONTS } from "@shared/readerType";
import { AppRouter } from "@/app/router";
import { getDemoReader } from "@/mocks/demoData";
import type { ReaderContentPage } from "@/types/library";
import { readReadingPosition, writeReadingPosition } from "@/features/library/readingShelf";
import type { ShelfNeighbor, ShelfNeighbors, ShelfWork } from "@/services/shelfApi";
import ReaderPage from "./ReaderPage";
import { READER_SETTINGS_KEY, READING_FONT_VARIABLE } from "./readingFont";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  convertFileSrc: (path: string, protocol: string) => `http://${protocol}.localhost/${path}`,
}));

const api = vi.hoisted(() => ({
  shelfWork: vi.fn(),
  shelfContent: vi.fn(),
  shelfOutline: vi.fn(),
  shelfSearchContent: vi.fn(),
  shelfNeighbors: vi.fn(),
  shelfRenderPdfPage: vi.fn(),
  shelfReadingPosition: vi.fn(),
  shelfSetReadingPosition: vi.fn(),
}));
vi.mock("@/services/shelfApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/shelfApi")>();
  return { ...actual, ...api, shelfRouteWorkId: (id: string) => id === "101" ? id : actual.shelfRouteWorkId(id) };
});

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
  return {
    ...actual,
    shelfReaderSource: (id: string) => {
      const source = actual.shelfReaderSource(id);
      return id === "101" ? readerTestSource(source, dbApi) : source;
    },
  };
});

const WORK = "0195f1c2-0000-7000-8000-000000000001";
const FIRST = "0195f1c2-0000-7000-8000-000000000011";
const SECOND = "0195f1c2-0000-7000-8000-000000000012";
const IMAGE = "cd".repeat(32);

const work: ShelfWork = {
  id: WORK,
  snapshot_id: SECOND,
  edit_id: null,
  provider: "pixiv",
  external_key: "12345",
  content_type: "novel",
  title: "題",
  author_name: "作者",
  saved_at: Date.UTC(2026, 0, 2),
  published_at: Date.UTC(2025, 11, 31),
  updated_at: null,
  text_length: 7,
  logical_size: 4096,
  media_count: 1,
  version_number: 2,
  favorite: false,
  watching: false,
  revised: true,
  image_count: 1,
  file_count: 0,
  excerpt: null,
  tags: [],
  cover: null,
  series_title: null,
  series_position: null,
  coverFile: null,
  caption: null,
  authorKey: "77",
  seriesKey: null,
  editBaseVersion: null,
  versions: [
    { snapshot: FIRST, version: 1, saved_at: Date.UTC(2026, 0, 1), text_length: 3 },
    { snapshot: SECOND, version: 2, saved_at: Date.UTC(2026, 0, 2), text_length: 7 },
  ],
};

const PREVIOUS = "0195f1c2-0000-7000-8000-000000000002";
const NEXT = "0195f1c2-0000-7000-8000-000000000003";
const COVER = "ef".repeat(32);

function card(id: string, title: string, extra: Partial<ShelfNeighbor> = {}): ShelfNeighbor {
  return { ...work, id, snapshot_id: id, title, text_length: 1100, excerpt: null, coverFile: null, reading: false, ...extra };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function content(page: number, html: string): ReaderContentPage {
  return { page, pageCount: 2, html, plainText: html.replace(/<[^>]+>/g, ""), totalPlainTextChars: 200, sourcePageStarts: [0, 1] };
}

function renderReader(hash = "#/reader/101") {
  window.location.hash = hash;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<MantineProvider><QueryClientProvider client={client}><AppRouter><ReaderPage /></AppRouter></QueryClientProvider></MantineProvider>);
}

describe("ReaderPage position restoration", () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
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

describe("ReaderPage library works", () => {
  beforeEach(() => {
    window.localStorage.clear();
    for (const fn of Object.values(api)) fn.mockReset();
    api.shelfWork.mockResolvedValue(work);
    api.shelfContent.mockImplementation(async (_work: string, snapshot: string | null, page: number) => ({
      page,
      pageCount: 1,
      html: `<p>${snapshot === FIRST ? "古い版の本文" : "今の本文"}</p><img class="novel-image" data-local-path="${IMAGE}" alt="挿絵" />`,
      totalPlainTextChars: 7,
      sourcePageStarts: [0],
    }));
    api.shelfOutline.mockResolvedValue([]);
    api.shelfSearchContent.mockResolvedValue([]);
    api.shelfNeighbors.mockResolvedValue([]);
    api.shelfReadingPosition.mockResolvedValue({ generation: "0", position: null });
    api.shelfSetReadingPosition.mockResolvedValue("1");
  });

  it("reads the body, images and outline from the shelf and opens the shelf editor", async () => {
    renderReader(`#/reader/${WORK.toUpperCase()}`);
    expect(await screen.findByText("今の本文")).toBeInTheDocument();
    // ID は小文字にそろえて読む（読書位置としおりの鍵も同じ）。
    expect(api.shelfWork).toHaveBeenCalledWith(WORK);
    expect(api.shelfContent).toHaveBeenCalledWith(WORK, null, 0);
    expect(api.shelfOutline).toHaveBeenCalledWith(WORK, null);
    expect(screen.getByAltText("挿絵")).toHaveAttribute("src", `http://piep-library.localhost/${IMAGE}`);
    fireEvent.click(screen.getByRole("button", { name: "編集" }));
    await waitFor(() => expect(window.location.hash).toBe(`#/editor/${WORK}`));
  });

  it("opens the original pages of a PDF attachment from the library", async () => {
    const pdf = "ab".repeat(32);
    api.shelfContent.mockResolvedValue({
      page: 0,
      pageCount: 1,
      html: `<div class="attachment-notice">取り込んだ本文 <button type="button" class="attachment-original" data-local-path="${pdf}" data-file-name="本文.pdf">原本を見る</button></div><p>今の本文</p>`,
      totalPlainTextChars: 4,
      sourcePageStarts: [0],
    });
    api.shelfRenderPdfPage.mockResolvedValue({ image: "data:image/webp;base64,page", width: 1200, height: 1553, pageCount: 2 });
    renderReader(`#/reader/${WORK}`);
    fireEvent.click(await screen.findByRole("button", { name: "原本を見る" }));
    expect(await screen.findByRole("img", { name: "本文.pdf の 1 ページ目" })).toBeInTheDocument();
    expect(api.shelfRenderPdfPage).toHaveBeenCalledWith(WORK, pdf, 0, expect.any(Number));
  });

  it("端末内に位置がなければ同じ端末が棚に書いたページから開く", async () => {
    api.shelfReadingPosition.mockResolvedValue({ generation: "1", position: { page: 2, ratio: 0.3, finished: false, mine: true, updatedAt: 1 } });
    api.shelfContent.mockImplementation(async (_work: string, _snapshot: string | null, page: number) => ({
      page,
      pageCount: 2,
      html: page === 0 ? "<p>最初のページ</p>" : "<p>読みかけのページ</p>",
      totalPlainTextChars: 13,
      sourcePageStarts: [0, 1],
    }));
    expect(readReadingPosition(WORK, null)).toBeNull();
    renderReader(`#/reader/${WORK}`);
    expect(await screen.findByText("読みかけのページ")).toBeInTheDocument();
    expect(api.shelfContent).toHaveBeenCalledWith(WORK, null, 1);
  });

  it("labels an edit based on an older version", async () => {
    api.shelfWork.mockResolvedValue({ ...work, edit_id: FIRST, editBaseVersion: 1 });
    renderReader(`#/reader/${WORK}`);
    expect(await screen.findByText("編集版（v1基準）")).toBeInTheDocument();
  });

  it("does not warn about an edit made on the current version", async () => {
    api.shelfWork.mockResolvedValue({ ...work, edit_id: FIRST, editBaseVersion: 2 });
    renderReader(`#/reader/${WORK}`);
    expect(await screen.findByText("今の本文")).toBeInTheDocument();
    expect(screen.getAllByText("編集版").length).toBeGreaterThan(0);
    expect(screen.queryByText(/基準）/)).toBeNull();
  });

  it("offers the previous and next works of the series and the author from the library", async () => {
    const rows: ShelfNeighbors[] = [
      { kind: "series", id: "s", title: "続き物", ordered: true, position: 2, total: 3, missing: 0, previous: card(PREVIOUS, "前の回"), next: card(NEXT, "次の回", { coverFile: COVER, author_name: "別名", excerpt: "一行目<br />二行目", reading: true }) },
      { kind: "person", id: "p", title: "", ordered: false, position: 5, total: 9, missing: 0, previous: card(PREVIOUS, "前の回"), next: null },
    ];
    api.shelfNeighbors.mockResolvedValue(rows);
    renderReader(`#/reader/${WORK}`);
    expect(await screen.findByText("公式シリーズ「続き物」")).toBeInTheDocument();
    expect(api.shelfNeighbors).toHaveBeenCalledWith(WORK);
    expect(screen.getByText("2 / 3 · 公式順")).toBeInTheDocument();
    // 名前のない作者の並びは、作品の作者名で名乗る。読む順ではないので「前の作品」と呼ばない。
    expect(screen.getByText("作者の作品")).toBeInTheDocument();
    expect(screen.getByText("9作品の公開順")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "並びの前：前の回" })).toBeInTheDocument();
    const next = screen.getByRole("button", { name: "次の作品：次の回" });
    // 隣の作品の表紙・作者・字数は並びと一緒に届く。読みかけなら続きからと名乗る。
    expect(next.querySelector("img")).toHaveAttribute("src", `http://piep-library.localhost/${COVER}`);
    expect(next).toHaveTextContent("別名 · 1,100字 · 約2分");
    expect(next).toHaveTextContent("読みかけ・続きから");
    // 説明の HTML は地の文にして見せる。
    expect(next).toHaveTextContent("一行目 二行目");
    expect(next).not.toHaveTextContent("<br />");
    fireEvent.click(next);
    await waitFor(() => expect(window.location.hash).toBe(`#/reader/${NEXT}`));
  });

  it("offers the next work only when the collection actually has a reading order", async () => {
    api.shelfNeighbors.mockResolvedValue([
      { kind: "collection", id: "c", title: "雨の記憶", ordered: true, position: 1, total: 2, missing: 0, previous: null, next: card(NEXT, "となりの話", { author_name: "隣の作者", text_length: 11000, excerpt: "雨の夜に始まる話。" }) },
    ] satisfies ShelfNeighbors[]);
    renderReader(`#/reader/${WORK}`);
    expect(await screen.findByText("コレクション「雨の記憶」")).toBeInTheDocument();
    // 順序付きなので現在位置と「読む順あり」を示し、次の作品へ進める。
    expect(screen.getByText(/1 \/ 2/)).toBeInTheDocument();
    expect(screen.getByText(/読む順あり/)).toBeInTheDocument();
    expect(screen.queryByText("読む順は決まっていません。同じまとまりの作品です。")).toBeNull();
    // 題だけでは何の話か分からなかった。作者・分量・書き出しを札に載せる。
    const next = screen.getByRole("button", { name: "次の作品：となりの話" });
    expect(next).toHaveTextContent("隣の作者 · 11,000字 · 約20分");
    expect(next).toHaveTextContent("雨の夜に始まる話。");
  });

  it("never presents an unordered collection as a serial", async () => {
    api.shelfNeighbors.mockResolvedValue([
      { kind: "collection", id: "c", title: "雨の記憶", ordered: false, position: 1, total: 2, missing: 0, previous: null, next: card(NEXT, "となりの話") },
    ] satisfies ShelfNeighbors[]);
    renderReader(`#/reader/${WORK}`);
    expect(await screen.findByText("コレクション「雨の記憶」")).toBeInTheDocument();
    // 順序なしを「続編」として見せない。
    await waitFor(() => expect(screen.getByText("読む順は決まっていません。同じまとまりの作品です。")).toBeInTheDocument());
    expect(screen.getByText(/順序なし/)).toBeInTheDocument();
    expect(screen.queryByText(/次の作品/)).toBeNull();
    expect(screen.queryByText(/前の作品/)).toBeNull();
    expect(screen.queryByText(/\d+ \/ \d+/)).toBeNull();
    // 隣の作品自体は開ける。順序を主張しないだけである。
    expect(screen.getByRole("button", { name: "並びの次：となりの話" })).toBeInTheDocument();
  });

  it("continues a work at the place and bookmarks kept on this device", async () => {
    api.shelfContent.mockImplementation(async (_work: string, _snapshot: string | null, page: number) => ({
      page, pageCount: 3, html: `<p>${page + 1}ページ目の本文</p>`, totalPlainTextChars: 30, sourcePageStarts: [0],
    }));
    // 端末が憶えた位置としおり（作品の ID で引く）。
    writeReadingPosition(WORK, null, { page: 2, top: 0 });
    window.localStorage.setItem("piep.bookmarks", JSON.stringify({
      [WORK]: [{ id: "b1", page: 3, top: 0, label: "3ページ", createdAt: "2026-11-15T00:00:00Z" }],
    }));
    renderReader(`#/reader/${WORK}`);
    expect(await screen.findByText("2ページ目の本文")).toBeInTheDocument();
    expect(api.shelfContent).toHaveBeenCalledWith(WORK, null, 1);
    expect(screen.getByRole("button", { name: "しおり一覧（1件）" })).toBeInTheDocument();
  });

  it("omits the continuation badge when only a local scroll position remains", async () => {
    api.shelfNeighbors.mockResolvedValue([
      { kind: "series", id: "s", title: "続き物", ordered: true, position: 1, total: 2, missing: 0, previous: null, next: card(NEXT, "次の回") },
    ] satisfies ShelfNeighbors[]);
    writeReadingPosition(NEXT, null, { page: 1, top: 40 });
    renderReader(`#/reader/${WORK}`);
    expect(await screen.findByRole("button", { name: "次の作品：次の回" })).not.toHaveTextContent("読みかけ・続きから");
  });

  it("reads a saved version by turning its number into that version's snapshot", async () => {
    renderReader(`#/reader/${WORK}?version=1`);
    expect(await screen.findByText("古い版の本文")).toBeInTheDocument();
    await waitFor(() => expect(api.shelfContent).toHaveBeenCalledWith(WORK, FIRST, 0));
    expect(api.shelfContent).not.toHaveBeenCalledWith(WORK, null, 0);
  });

  /** 読みかけかどうかは、閉じる直前にどこを開いていたかで決める。先頭なら読みかけにしない。 */
  describe("where the reader was when it closed", () => {
    const scrollTo = async (viewport: HTMLElement, top: number) => {
      viewport.scrollTop = top;
      fireEvent.scroll(viewport);
      await new Promise((done) => setTimeout(done, 450));
    };
    const openViewport = async () => {
      const view = renderReader(`#/reader/${WORK}`);
      expect(await screen.findByText("今の本文")).toBeInTheDocument();
      const viewport = view.container.querySelector<HTMLElement>(".reader-scroll .mantine-ScrollArea-viewport")!;
      Object.defineProperties(viewport, {
        scrollHeight: { configurable: true, value: 2_000 },
        clientHeight: { configurable: true, value: 400 },
      });
      await waitFor(() => expect(api.shelfReadingPosition).toHaveBeenCalled());
      return { view, viewport };
    };

    it("does not record anything for a work that was only opened", async () => {
      const { view } = await openViewport();
      view.unmount();
      expect(api.shelfSetReadingPosition).not.toHaveBeenCalled();
      expect(readReadingPosition(WORK, null)).toBeNull();
    });

    it("does not overwrite a finished position when the browser reports restoration", async () => {
      api.shelfReadingPosition.mockResolvedValue({ generation: "1", position: { page: 1, ratio: 1, finished: true, mine: false, updatedAt: 1 } });
      writeReadingPosition(WORK, null, { page: 1, top: 350 });
      const { view, viewport } = await openViewport();
      await waitFor(() => expect(viewport.scrollTop).toBe(350));
      fireEvent.scroll(viewport);
      view.unmount();
      // アンマウントで保留中の位置を書き切る。復元から出た通知では書き込みが生じない。
      await act(async () => {});
      expect(api.shelfSetReadingPosition).not.toHaveBeenCalled();
    });

    it("sends one finished update while moving at the end of the same work", async () => {
      const { view, viewport } = await openViewport();
      await scrollTo(viewport, 1600);
      await waitFor(() => expect(api.shelfSetReadingPosition).toHaveBeenCalledWith(WORK, null, 1, 1, true, "0"));
      await scrollTo(viewport, 1599);
      await scrollTo(viewport, 1600);
      view.unmount();
      expect(api.shelfSetReadingPosition).toHaveBeenCalledTimes(1);
    });

    it("読了の書き込みに失敗した後は再確認せずに上書きしない", async () => {
      api.shelfSetReadingPosition.mockRejectedValueOnce(new Error("試験用の書き込み失敗"));
      const { view, viewport } = await openViewport();
      await scrollTo(viewport, 1600);
      await waitFor(() => expect(api.shelfSetReadingPosition).toHaveBeenCalledTimes(1));
      await scrollTo(viewport, 1599);
      await scrollTo(viewport, 1600);
      view.unmount();
      await act(async () => {});
      expect(api.shelfSetReadingPosition).toHaveBeenCalledTimes(1);
    });

    it("forgets the place when the reader scrolled a little and came back to the start", async () => {
      const { view, viewport } = await openViewport();
      await scrollTo(viewport, 300);
      await waitFor(() => expect(api.shelfSetReadingPosition).toHaveBeenCalled());
      await scrollTo(viewport, 0);
      await scrollTo(viewport, 1);
      view.unmount();
      expect(readReadingPosition(WORK, null)).toBeNull();
      await waitFor(() => expect(api.shelfSetReadingPosition).toHaveBeenLastCalledWith(WORK, null, null, 0, false, "1"));
      // 先頭にいるあいだ動かしても、消しに行くのは一度だけ。
      expect(api.shelfSetReadingPosition).toHaveBeenCalledTimes(2);
    });

    it("棚で位置が変わった場合に読み始めの世代を送り、その後の消去を送らない", async () => {
      const openedGeneration = "9007199254740993";
      api.shelfReadingPosition.mockResolvedValue({ generation: openedGeneration, position: null });
      api.shelfSetReadingPosition.mockRejectedValueOnce("読書位置が競合しました");
      const { view, viewport } = await openViewport();
      await scrollTo(viewport, 300);
      await waitFor(() => expect(api.shelfSetReadingPosition)
        .toHaveBeenCalledWith(WORK, null, 1, expect.any(Number), false, openedGeneration));
      expect(readReadingPosition(WORK, null)).toMatchObject({ top: 300 });
      await scrollTo(viewport, 0);
      view.unmount();
      expect(api.shelfSetReadingPosition).toHaveBeenCalledTimes(1);
    });

    it("removes a position written on a later page after returning to the start", async () => {
      api.shelfContent.mockImplementation(async (_work: string, _snapshot: string | null, page: number) => ({
        page, pageCount: 2, html: `<p>${page === 0 ? "今の本文" : "次のページ"}</p>`, totalPlainTextChars: 9, sourcePageStarts: [0, 1],
      }));
      api.shelfSetReadingPosition.mockResolvedValue("2");
      const { view, viewport } = await openViewport();
      fireEvent.click(screen.getByRole("button", { name: "次のページを読む" }));
      expect(await screen.findByText("次のページ")).toBeInTheDocument();
      await scrollTo(viewport, 300);
      await waitFor(() => expect(api.shelfSetReadingPosition).toHaveBeenLastCalledWith(WORK, null, 2, expect.any(Number), false, expect.any(String)));
      fireEvent.click(screen.getByRole("button", { name: "1" }));
      expect(await screen.findByText("今の本文")).toBeInTheDocument();
      await scrollTo(viewport, 200);
      await scrollTo(viewport, 0);
      view.unmount();
      await waitFor(() => expect(api.shelfSetReadingPosition).toHaveBeenLastCalledWith(WORK, null, null, 0, false, expect.any(String)));
    });

    it("starts from the beginning when another device removed the position", async () => {
      writeReadingPosition(WORK, null, { page: 1, top: 350 });
      api.shelfReadingPosition.mockResolvedValue({ generation: "2", position: null, clearedAt: Date.now() + 60_000 });
      const { view, viewport } = await openViewport();
      await waitFor(() => expect(viewport.scrollTop).toBe(0));
      view.unmount();
      expect(api.shelfSetReadingPosition).not.toHaveBeenCalled();
    });

    it("leaves the shelf position alone while reading an older version", async () => {
      const view = renderReader(`#/reader/${WORK}?version=1`);
      await waitFor(() => expect(api.shelfContent).toHaveBeenCalledWith(WORK, FIRST, 0));
      view.unmount();
      expect(api.shelfReadingPosition).not.toHaveBeenCalled();
    });

    it("keeps a finished work finished when it is reopened and closed at the start", async () => {
      api.shelfReadingPosition.mockResolvedValue({ generation: "1", position: { page: 1, ratio: 1, finished: true, mine: true, updatedAt: 1 } });
      api.shelfSetReadingPosition.mockResolvedValueOnce("2");
      const { view, viewport } = await openViewport();
      await scrollTo(viewport, 300);
      // 読み返すと、いったん読みかけとして書く。
      await waitFor(() => expect(api.shelfSetReadingPosition).toHaveBeenLastCalledWith(WORK, null, 1, expect.any(Number), false, "1"));
      await scrollTo(viewport, 0);
      view.unmount();
      // 先頭に戻って閉じたら、読みかけを消すのでなく読了に戻す。
      await waitFor(() => expect(api.shelfSetReadingPosition).toHaveBeenLastCalledWith(WORK, null, 1, 1, true, "2"));
      expect(readReadingPosition(WORK, null)).toBeNull();
    });
  });
});
