import { AppRouter } from "@/app/router";
import { MantineProvider } from "@mantine/core";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { JobResults } from "./JobRunPanel";
import type { UpdateJobItemState, UpdateJobSnapshot } from "@/services/updateJobApi";

const job = {
  jobId: "job-history-review", status: "completed", scope: "author", mode: "check_only",
  totals: 20, processed: 20, candidateCount: 0, savedCount: 0, errorCount: 0, heldCount: 7,
  startedAt: "2026-10-07T10:32:14Z", finishedAt: "2026-10-07T10:32:25Z",
} as UpdateJobSnapshot;

/** 結果の表の、名前の隣の値。 */
const fact = (label: string) => [...document.querySelectorAll("dt")].find((term) => term.textContent === label)?.nextElementSibling?.textContent;

it("shows job-only missing posts in this run's results without sending users to deferred candidates", async () => {
  const items: UpdateJobItemState[] = [
    ...Array.from({ length: 7 }, (_, index) => ({ source: "fanbox", sourceId: `repost-${index}`, itemType: "work", title: `再掲 ${index}`, status: "held", error: "公開元で投稿が見つからないため確認を保留しました" })),
    ...Array.from({ length: 12 }, (_, index) => ({ source: "fanbox", sourceId: `old-${index}`, itemType: "work", title: `旧投稿 ${index}`, status: "skipped", error: null })),
    { source: "fanbox", sourceId: "creator", itemType: "target", title: "氷砂糖", status: "done", error: null },
  ];
  render(<MantineProvider><AppRouter><JobResults job={job} items={items} loading={false} error={null} onRetry={vi.fn()} onShowDeferred={vi.fn()} /></AppRouter></MantineProvider>);
  expect(fact("変更なし")).toBe("12件");
  expect(fact("見つからない")).toBe("7件");
  expect(screen.getByRole("heading", { name: /保留になった作品\s*7作品/ })).toBeInTheDocument();
  expect(screen.queryByText("公開元で投稿が見つからないため確認を保留しました")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "再掲 0の状態の詳細" }));
  expect(await screen.findByText("公開元で投稿が見つからないため確認を保留しました")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "「保留」を開く" })).not.toBeInTheDocument();
});

it("shows a missing pixiv work as held with its source ID and no job error", async () => {
  render(<MantineProvider><AppRouter><JobResults
    job={{ ...job, totals: 2, processed: 2, heldCount: 1 }}
    items={[
      { source: "pixiv", sourceId: "90000001", itemType: "target", title: "架空作家", status: "done", error: null },
      { source: "pixiv", sourceId: "90000008", itemType: "work", title: "公開停止のお知らせ", status: "held", error: "公開元で投稿が見つからないため確認を保留しました。保存済みの作品ID 90000008 は保持しています" },
    ]}
    loading={false} error={null} onRetry={vi.fn()} onShowDeferred={vi.fn()}
  /></AppRouter></MantineProvider>);
  expect(fact("見つからない")).toBe("1件");
  expect(screen.getByText("公開停止のお知らせ")).toBeInTheDocument();
  expect(screen.queryByText(/保存済みの作品ID 90000008 は保持しています/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "公開停止のお知らせの状態の詳細" }));
  expect(await screen.findByText(/保存済みの作品ID 90000008 は保持しています/)).toBeInTheDocument();
  expect(fact("エラー")).toBeUndefined();
});

it("opens the saved work from the result row without shifting the row content", () => {
  window.location.hash = "#/updates";
  const id = "019ad000-0000-7000-8000-000000000042";
  render(<MantineProvider><AppRouter><JobResults
    job={{ ...job, totals: 1, processed: 1, heldCount: 1 }}
    items={[{ source: "fanbox", sourceId: "saved-1", itemType: "work", title: "保存済み作品", status: "held", error: "閲覧条件待ち", workId: id }]}
    loading={false} error={null} onRetry={vi.fn()} onShowDeferred={vi.fn()}
  /></AppRouter></MantineProvider>);
  fireEvent.click(screen.getByRole("button", { name: "保存済み作品の保存した詳細を開く" }));
  expect(window.location.hash).toContain(`/works/${id}`);
});

it("offers the deferred shelf only for an access restriction", () => {
  const onShowDeferred = vi.fn();
  render(<MantineProvider><AppRouter><JobResults
    job={{ ...job, totals: 1, processed: 1, heldCount: 1 }}
    items={[{ source: "fanbox", sourceId: "restricted", itemType: "work", title: "支援作品", status: "held", error: "[閲覧制限] 月額1000円以上" }]}
    loading={false} error={null} onRetry={vi.fn()} onShowDeferred={onShowDeferred}
  /></AppRouter></MantineProvider>);
  expect(fact("閲覧条件待ち")).toBe("1件");
  fireEvent.click(screen.getByRole("button", { name: "「保留」を開く" }));
  expect(onShowDeferred).toHaveBeenCalledOnce();
  expect(screen.queryByText(/保存済みの内容は、手元に残っています/)).not.toBeInTheDocument();
});
