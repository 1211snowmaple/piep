import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { NavigationProvider } from "./appHistory";
import type { PcMetadata, PcWork } from "./pcApi";
import { WorkFront } from "./WorkFront";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => [], isTauri: () => false, convertFileSrc: (path: string) => path }));

const work: PcWork = {
  id: "w1", snapshotId: "s", source: "pixiv", sourceId: "1", title: "星を編む人", authorName: "遠野つむぎ", authorId: "8", contentType: "novel",
  tags: ["連載"], excerpt: "一行目<br><br><br><br>二行目　", textLength: 32640, assetCount: 0, hasCover: false, currentVersion: 1, edited: false, editId: null,
  favorite: false, favoriteGeneration: "0", watching: false, seriesTitle: null, seriesId: null,
  readingScope: { libraryId: "l1", subjectId: "u1" }, sourceCreatedAt: "2026-12-01T00:00:00Z", savedAt: "2026-12-02T00:00:00Z",
};
const metadata = { work, people: [], series: [], versions: [], missingImages: 0, hold: null, notes: [] } as unknown as PcMetadata;

function front(props: Partial<React.ComponentProps<typeof WorkFront>> = {}) {
  const onRead = vi.fn();
  const push = vi.fn();
  const navigation = { canBrowseServer: true, canWriteFavorites: false, push } as unknown as React.ComponentProps<typeof NavigationProvider>["value"];
  const view = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><NavigationProvider value={navigation}>
    <WorkFront work={work} metadata={metadata} resuming={false} onRead={onRead} onRemoved={() => {}} {...props} />
  </NavigationProvider></QueryClientProvider>);
  return { ...view, onRead, push };
}

afterEach(cleanup);

it("題・概要・操作を本文の前に並べ、空行の連なりは一つに詰める", () => {
  const { container, onRead, push } = front();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("星を編む人");
  expect(container.querySelector(".detail-description")!.textContent).toBe("一行目\n\n二行目");
  fireEvent.click(screen.getByRole("button", { name: "本文へ" }));
  expect(onRead).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "連載" }));
  expect(push).toHaveBeenCalledWith({ page: expect.objectContaining({ criteria: expect.objectContaining({ tag: ["連載"] }) }), reader: null });
});

it("読みかけは続きを読むにし、概要やタグの無い作品では空の欄を残さない", () => {
  const { container } = front({ resuming: true, work: { ...work, excerpt: null, tags: [] }, metadata: null });
  expect(screen.getByRole("button", { name: "続きを読む" })).toBeTruthy();
  expect(container.querySelector(".detail-description, .detail-tags, .reader-front__more")).toBeNull();
});
