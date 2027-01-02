import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NavigationProvider } from "./appHistory";
import type { PcWork } from "./pcApi";
import { adoptShelf } from "./shelf";
import { SelectButton, SelectionBar, selectionOf, useWorkSelection } from "./workSelection";
import { WorkCard } from "./WorkCard";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke, isTauri: () => true, convertFileSrc: (path: string) => path }));

const work = (number: number, extra: Partial<PcWork> = {}): PcWork => ({
  id: `0195f1c2-0000-7000-8000-00000000000${number}`, snapshotId: "s", source: "pixiv", sourceId: String(number), title: `作品${number}`,
  authorName: "遠野つむぎ", authorId: "8", contentType: "novel", tags: [], excerpt: "", textLength: 10, assetCount: 0,
  hasCover: false, currentVersion: 1, edited: false, editId: null, favorite: false, favoriteGeneration: "0", watching: false, seriesTitle: null, seriesId: null,
  readingScope: { libraryId: "l1", subjectId: "u1" }, sourceCreatedAt: null, savedAt: null, ...extra,
} as PcWork);

const shelf = { libraryId: "0195f1c2-0000-7000-8000-0000000000a1", subjectId: "0195f1c2-0000-7000-8000-0000000000a2", syncEpoch: "0195f1c2-0000-7000-8000-0000000000a3", connectionGeneration: 1 };
const onSaved = vi.fn();
const onRead = vi.fn();

function List({ works, onDeleteSaved, saved = new Set<string>(), reading, more }: { works: PcWork[]; onDeleteSaved?: (works: PcWork[]) => Promise<void>; saved?: Set<string>; reading?: "reading" | "finished"; more?: (limit: number) => Promise<PcWork[]> }) {
  const selection = useWorkSelection();
  return <><SelectButton selection={selection} />
    {works.map((item) => <WorkCard key={item.id} work={item} select={selectionOf(selection, item)} onRead={onRead} onDetail={vi.fn()} />)}
    <SelectionBar selection={selection} items={works} onSaved={onSaved} savedIds={saved} onDeleteSaved={onDeleteSaved} reading={reading} more={more} /></>;
}

function show(props: React.ComponentProps<typeof List>) {
  const navigation = { canBrowseServer: true, canWriteFavorites: true, push: vi.fn(), replace: vi.fn(), back: vi.fn(), depth: 1 } as unknown as React.ComponentProps<typeof NavigationProvider>["value"];
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><NavigationProvider value={navigation}><List {...props} /></NavigationProvider></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "選択" }));
}
const pick = (name: string) => fireEvent.click(screen.getByRole("checkbox", { name: `${name}を選択` }));
const sent = (command: string) => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  invoke.mockReset().mockResolvedValue(undefined);
  adoptShelf({ paired: true, reachable: true, url: "u", deviceName: "d", issue: null, capabilities: [], shelf: { scope: shelf, readerBundle: true, mutations: true } });
  onSaved.mockReset();
  onRead.mockReset();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("まとめて選ぶ", () => {
  it("選んでいる間はカードを押しても読まず、やめると選んだ物も忘れる", () => {
    show({ works: [work(1), work(2)] });
    pick("作品1");
    expect(screen.getByText("1作品を選択中")).toBeTruthy();
    expect(onRead).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "選択した作品の操作" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "選択" }));
    expect(screen.getByText("作品を選択")).toBeTruthy();
  });

  it("端末の戻るは、画面を移る前に選択をやめる", () => {
    show({ works: [work(1)] });
    act(() => { expect((window as unknown as { piepAndroidLayerBack: () => boolean }).piepAndroidLayerBack()).toBe(true); });
    expect(screen.queryByRole("region", { name: "選択した作品の操作" })).toBeNull();
    expect((window as unknown as { piepAndroidLayerBack?: unknown }).piepAndroidLayerBack).toBeUndefined();
  });

  it("お気に入りは、まだ付いていない作品にだけ送る", async () => {
    invoke.mockImplementation(async (name: string) => name === "pc_set_favorite" ? { favorite: true, generation: "1", conflict: false } : undefined);
    show({ works: [work(1), work(2, { favorite: true })] });
    fireEvent.click(screen.getByRole("button", { name: "表示中の2作品を選択" }));
    fireEvent.click(screen.getByRole("button", { name: "お気に入り" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "選択した作品の操作" })).toBeNull());
    expect(sent("pc_set_favorite")).toHaveLength(1);
    expect(sent("pc_set_favorite")[0]).toMatchObject({ work: work(1).id, favorite: true });
  });

  it("端末への保存は一作品ずつで、つながらなくなったら残りを試さない", async () => {
    let calls = 0;
    invoke.mockImplementation(async (name: string) => {
      if (name !== "offline_save_shelf_work") return undefined;
      calls += 1;
      if (calls === 2) throw { code: "offline", message: "接続できません" };
      return { work: { id: work(1).id, tags: [] }, readingScope: shelf };
    });
    show({ works: [work(1), work(2), work(3)] });
    fireEvent.click(screen.getByRole("button", { name: "表示中の3作品を選択" }));
    fireEvent.click(screen.getByRole("button", { name: "端末に保存" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(calls).toBe(2);
  });

  it("先頭からまとめて選ぶ時は続きを読み、上限を越えない", async () => {
    const more = vi.fn(async (limit: number) => [work(1), work(2), work(3)].slice(0, limit));
    show({ works: [work(1)], more });
    fireEvent.click(screen.getByRole("button", { name: "表示中の1作品を選択" }));
    fireEvent.click(screen.getByRole("button", { name: "先頭の300作品を選択" }));
    await screen.findByText("3作品を選択中");
    expect(more).toHaveBeenCalledWith(300);
  });

  it("端末からの削除は、保存してある作品だけを、確かめてから消す", async () => {
    const onDeleteSaved = vi.fn(async () => undefined);
    show({ works: [work(1), work(2)], saved: new Set([work(2).id]), onDeleteSaved });
    fireEvent.click(screen.getByRole("button", { name: "表示中の2作品を選択" }));
    fireEvent.click(screen.getByRole("button", { name: "その他" }));
    fireEvent.click(screen.getByRole("button", { name: "端末から削除（1作品）" }));
    expect(onDeleteSaved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "1作品を端末から削除" }));
    await waitFor(() => expect(onDeleteSaved).toHaveBeenCalledWith([expect.objectContaining({ id: work(2).id })]));
  });

  it.each([["reading", "読みかけから外す"], ["finished", "未読に戻す"]] as const)("%s の一覧で「%s」を押すと、端末の位置を頭へ戻し、ほかの端末にも伝える", async (reading, label) => {
    show({ works: [work(1)], reading });
    pick("作品1");
    fireEvent.click(screen.getByRole("button", { name: "その他" }));
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(sent("pc_reading_sync").length).toBeGreaterThan(0));
    expect(sent("pc_reading_record")[0]).toMatchObject({ work: work(1).id, finished: false, location: { page: 0, ratioPpm: 0 } });
    expect(sent("reading_local_put").slice(-1)[0]).toMatchObject({ reading: { page: 0, shelved: false, finished: false, progress: 0 } });
  });
});
