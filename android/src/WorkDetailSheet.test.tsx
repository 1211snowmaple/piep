import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { NavigationProvider } from "./appHistory";
import type { PcWork } from "./pcApi";
import { WorkDetailSheet } from "./WorkDetailSheet";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => [], isTauri: () => false, convertFileSrc: (path: string) => path }));
afterEach(cleanup);

const work = {
  id: "w1", snapshotId: "s", source: "pixiv", sourceId: "1", title: "星を編む人", authorName: "遠野つむぎ", authorId: "8", contentType: "novel",
  tags: ["連載"], excerpt: "一行目", textLength: 32640, assetCount: 0, hasCover: false, currentVersion: 1, edited: false, editId: null,
  favorite: false, favoriteGeneration: "0", watching: false, seriesTitle: null, seriesId: null,
  readingScope: { libraryId: "l1", subjectId: "u1" }, sourceCreatedAt: "2026-12-01T00:00:00Z", savedAt: "2026-12-02T00:00:00Z",
} as PcWork;

it("詳しい情報が届く前から一覧で知っている分を見せ、読むボタンで本文へ進む", () => {
  const onRead = vi.fn();
  const navigation = { canBrowseServer: true, canWriteFavorites: false, push: vi.fn() } as unknown as React.ComponentProps<typeof NavigationProvider>["value"];
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><NavigationProvider value={navigation}>
    <WorkDetailSheet work={work} onRead={onRead} onSaved={() => {}} onClose={() => {}} />
  </NavigationProvider></QueryClientProvider>);
  expect(screen.getByRole("dialog", { name: "作品の詳細" }).textContent).toContain("一行目");
  fireEvent.click(screen.getByRole("button", { name: "読む" }));
  expect(onRead).toHaveBeenCalledOnce();
});
