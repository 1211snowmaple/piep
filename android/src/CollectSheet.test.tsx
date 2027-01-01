import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PcCollection, PcWork } from "./pcApi";

const api = vi.hoisted(() => ({ lists: [] as unknown[], joined: [] as unknown[], change: vi.fn() }));
vi.mock("./pcApi", async (original) => ({
  ...(await original<typeof import("./pcApi")>()),
  listPcCollections: async () => api.lists,
  getPcWorkCollections: async () => api.joined,
}));
vi.mock("./shelf", async (original) => ({
  ...(await original<typeof import("./shelf")>()),
  connectedShelf: () => ({}),
  changeCollection: api.change,
}));
import { CollectSheet } from "./CollectSheet";

const collection = (id: string) => ({ id, name: `束${id}`, memberCount: 1, collectionKind: "ordered" }) as unknown as PcCollection;
afterEach(cleanup);

it("付け外ししても行の順番を変えず、同じ所を押せば同じコレクションに戻せる", async () => {
  const [a, b, c] = ["a", "b", "c"].map(collection);
  api.lists = [a, b, c];
  api.joined = [];
  // サーバーは、変えたものを先頭にして返す。
  api.change.mockImplementation(async () => { api.lists = [b, a, c]; api.joined = [b]; });
  render(<QueryClientProvider client={new QueryClient()}><CollectSheet works={[{ id: "w" } as PcWork]} onClose={() => undefined} /></QueryClientProvider>);
  const names = () => screen.getAllByRole("checkbox").map((row) => row.querySelector("strong")!.textContent);
  await waitFor(() => expect(names()).toEqual(["束a", "束b", "束c"]));
  fireEvent.click(screen.getAllByRole("checkbox")[1]);
  await waitFor(() => expect(screen.getAllByRole("checkbox")[1]).toHaveProperty("ariaChecked", "true"));
  expect(names()).toEqual(["束a", "束b", "束c"]);
});
