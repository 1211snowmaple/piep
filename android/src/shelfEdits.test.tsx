import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CollectSheet } from "./CollectSheet";
import { WorkWatchButton } from "./WatchButton";
import { NavigationProvider } from "./appHistory";
import type { PcWork } from "./pcApi";
import { adoptShelf } from "./shelf";
import { forgetWatchChanges } from "./watching";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri: () => true, convertFileSrc: (path: string) => path }));

const scope = { libraryId: "library", subjectId: "reader", syncEpoch: "epoch", connectionGeneration: 1 };
const work = { id: "w1", source: "pixiv", sourceId: "1", title: "作品", watching: false, readSequence: 1 } as PcWork;
let allowed = true;
let member: string[] = [];

beforeEach(() => {
  allowed = true;
  member = [];
  adoptShelf({ paired: true, reachable: true, url: "u", deviceName: "d", issue: null, capabilities: [], shelf: { scope, readerBundle: true, mutations: true } });
  invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "pc_save_requests") return { allowed, items: [], waiting: [], refused: [] };
    if (command === "pc_watch_work") return { watching: args.watching };
    if (command === "pc_collections") return { items: [{ id: "c1", name: "冬の話", memberCount: 2, collectionKind: "manual" }], nextCursor: null };
    if (command === "pc_work_collections") return member.map((id) => ({ id, name: "冬の話", memberCount: 3, collectionKind: "manual" }));
    if (command === "pc_change_collection") { member = (args.add as string[]).length ? ["c1"] : []; return { id: "c1" }; }
    if (command === "pc_create_collection") return { id: "c2" };
    throw new Error(command);
  });
});
afterEach(() => { cleanup(); forgetWatchChanges(); invoke.mockReset(); });

const show = (node: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
  <NavigationProvider value={{ entry: { id: 0, page: { name: "settings" }, detail: null, reader: null }, depth: 0, push: vi.fn(), replace: vi.fn(), back: () => false, canBrowseServer: true, canWriteFavorites: true }}>{node}</NavigationProvider>
</QueryClientProvider>);
const sent = (command: string) => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args as Record<string, unknown>);

it("監視は返事を待たずに切り替わり、断られたら戻る", async () => {
  show(<WorkWatchButton work={work} className="card-action" />);
  fireEvent.click(await screen.findByRole("button", { name: "更新監視をオンにする" }));
  expect(screen.getByRole("button", { name: "更新監視をオフにする" }).getAttribute("aria-pressed")).toBe("true");
  await waitFor(() => expect(sent("pc_watch_work")).toEqual([expect.objectContaining({ work: "w1", watching: true })]));

  invoke.mockImplementationOnce(async () => { throw { code: "save_not_allowed", message: "許可がありません" }; });
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button").disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "更新監視をオフにする" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "更新監視をオフにする" }).getAttribute("aria-pressed")).toBe("true"));
});

it("保存の許可が無い端末では、監視は押せる形にしない", async () => {
  allowed = false;
  show(<WorkWatchButton work={{ ...work, watching: true }} className="card-action" />);
  await waitFor(() => expect(sent("pc_save_requests")).toHaveLength(1));
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("img", { name: "更新監視中" })).toBeTruthy();
});

it("一作品なら、入っている印を見ながら付け外しできる", async () => {
  show(<CollectSheet works={[work]} onClose={vi.fn()} />);
  const box = await screen.findByRole("checkbox", { name: /冬の話/ });
  expect(box.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(box);
  await waitFor(() => expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(screen.getByRole("checkbox"));
  await waitFor(() => expect(sent("pc_change_collection").map(({ add, remove }) => [add, remove])).toEqual([[["w1"], []], [[], ["w1"]]]));
});

it("新しいコレクションは、名前の前後の空白を除いて作る", async () => {
  const onClose = vi.fn();
  show(<CollectSheet works={[work, { ...work, id: "w2" }]} onClose={onClose} />);
  fireEvent.click(screen.getByRole("button", { name: "新しいコレクション" }));
  const name = screen.getByLabelText("新しいコレクションの名前");
  fireEvent.change(name, { target: { value: "　 " } });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "作成して追加" }).disabled).toBe(true);
  fireEvent.change(name, { target: { value: " 春の話 " } });
  fireEvent.click(screen.getByRole("button", { name: "作成して追加" }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(sent("pc_create_collection")[0]).toMatchObject({ title: "春の話", works: ["w1", "w2"] });
});
