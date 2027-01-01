import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ local: [] as object[], marks: new Map<string, object>(), search: vi.fn() }));
vi.mock("./recentReading", () => ({ useReadingShelf: () => fake.local }));
vi.mock("./readingMarks", () => ({ useReadingMarks: () => fake.marks }));
vi.mock("./shelf", () => ({ connectedShelfKey: () => "shelf" }));
vi.mock("./pcApi", () => ({ defaultPcSearch: {}, searchPcWorks: fake.search }));
import { useReadingWorks } from "./readingWorks";

const mark = (workId: string, readAt: number, finished: boolean, progress: number | null = null) => [workId, { workId, readAt, finished, progress }] as const;
const show = (online: boolean) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => useReadingWorks(true, online), { wrapper });
};
afterEach(() => { cleanup(); fake.search.mockReset(); });

it("ほかの端末で読み終えた作品も、読んだ順に読了へ並べる", async () => {
  fake.local = [{ work: { id: "here" }, at: 20, progress: 1, finished: true }];
  fake.marks = new Map([mark("here", 20, true, 1), mark("new", 30, true), mark("old", 10, true), mark("midway", 40, false)]);
  fake.search
    .mockResolvedValueOnce({ items: [{ id: "new" }, { id: "here" }, { id: "stale" }], nextCursor: "next" })
    .mockResolvedValueOnce({ items: [{ id: "old" }], nextCursor: "more" });
  const { result } = show(true);
  await waitFor(() => expect(result.current.map((item) => item.work.id)).toEqual(["new", "here", "old"]));
  // そろったら、残りのページは読まない。
  expect(fake.search).toHaveBeenCalledTimes(2);
});

it("端末の記録だけで足りる間と、つながらない間は通信しない", () => {
  fake.local = [{ work: { id: "here" }, at: 20, progress: 1, finished: true }];
  fake.marks = new Map([mark("here", 20, true, 1)]);
  show(true);
  fake.marks = new Map([mark("new", 30, true)]);
  expect(show(false).result.current).toHaveLength(1);
  expect(fake.search).not.toHaveBeenCalled();
});
