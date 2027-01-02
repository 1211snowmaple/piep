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
  const push = vi.fn();
  const navigation = { canBrowseServer: true, canWriteFavorites: false, push } as unknown as React.ComponentProps<typeof NavigationProvider>["value"];
  const view = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><NavigationProvider value={navigation}>
    <WorkFront work={work} metadata={metadata} onRemoved={() => {}} {...props} />
  </NavigationProvider></QueryClientProvider>);
  return { ...view, push };
}

afterEach(cleanup);

it("題・概要・操作を本文の前に並べ、空行の連なりは一つに詰める", () => {
  const { container, push } = front();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("星を編む人");
  expect(container.querySelector(".detail-description")!.textContent).toBe("一行目\n\n二行目");
  // 下へ送ればそのまま本文なので、扉には読むボタンを出さない。
  expect(screen.queryByRole("button", { name: /読む/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "連載" }));
  expect(push).toHaveBeenCalledWith({ page: expect.objectContaining({ criteria: expect.objectContaining({ tag: ["連載"] }) }), reader: null });
});

it("概要やタグの無い作品では空の欄を残さない", () => {
  const { container } = front({ work: { ...work, excerpt: null, tags: [] }, metadata: null });
  expect(container.querySelector(".detail-description, .detail-tags, .work-note")).toBeNull();
});

it("あらすじは選ぶまで見せず、概要と同じ場所で切り替える", () => {
  const notes = [{ kind: "synopsis", text: "結末", createdAt: "2026-12-30T00:00:00Z" }, { kind: "recap", text: "前の話", createdAt: "2026-12-30T00:00:00Z" }];
  const { container } = front({ metadata: { ...metadata, notes } as unknown as PcMetadata });
  expect(screen.queryByText("結末")).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "あらすじ" }));
  expect(screen.getByRole("tabpanel", { name: "あらすじ" }).textContent).toContain("結末");
  expect(container.querySelector(".detail-description")!.textContent).toBe("結末");
  // 前回のあらすじは、読み始める直前に畳んで置く。
  expect(container.querySelector(".reader-front__about")!.lastElementChild!.querySelector("summary")!.textContent).toContain("前回のあらすじ");
});
