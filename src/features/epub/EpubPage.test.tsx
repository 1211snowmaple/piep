import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { AppRouter } from "@/app/router";
import { useWorkspace, WorkspaceProvider } from "@/app/WorkspaceContext";
import { clearCompletedOperations, getOperationJobs, requestOperationCancel, retryOperation } from "@/features/jobs/operationJobs";
import { demoWorks } from "@/mocks/demoData";
import { readExportSettings, writeExportSettings } from "./exportSettings";
import { demoPreview, demoTemplates } from "./templateStudioDemo";
import { dismissEpubRun } from "./epubRun";
import type { ExportBatchResult, ExportedBook } from "@/types/epub";
import EpubPage from "./EpubPage";

const api = vi.hoisted(() => ({ exportEpubBatch: vi.fn(), cancelEpubExport: vi.fn() }));
const progressSubscription = vi.hoisted(() => ({ listen: vi.fn(), unlisten: vi.fn() }));
const opener = vi.hoisted(() => ({ openFilesystemPath: vi.fn() }));
vi.mock("@/services/dbApi", async (original) => ({
  ...(await original<typeof import("@/services/dbApi")>()),
  isTauriRuntime: () => true,
}));
vi.mock("@/services/epubApi", () => ({
  exportEpubBatch: api.exportEpubBatch,
  previewEpubTemplate: async () => demoPreview,
  listEpubTemplates: async () => demoTemplates,
  cancelEpubExport: api.cancelEpubExport,
}));
vi.mock("@/services/eventBus", () => ({
  subscribeTauriEvent: () => () => undefined,
  onTauriEvent: async (event: string, handler: unknown) => {
    progressSubscription.listen(event, handler);
    return progressSubscription.unlisten;
  },
}));
vi.mock("@/services/openerApi", () => ({ openFilesystemPath: opener.openFilesystemPath }));
const shelf = vi.hoisted(() => ({ byIds: vi.fn() }));
/** 棚の作品は UUID で積まれる。見本の作品を `w-番号` の ID で棚の作品として返す。 */
async function shelfWorks(ids: string[]) {
  return ids.flatMap((id) => {
    const work = demoWorks.find((item) => `w-${item.id}` === id);
    return work ? [{ ...work, id, shelf: true as const }] : [];
  });
}
vi.mock("@/features/library/shelf", async (original) => ({
  ...(await original<typeof import("@/features/library/shelf")>()),
  shelfEntriesByIds: shelf.byIds,
}));

/** 書けた作品と、書けなかった作品を並べた結果。 */
function batch(written: string[], broken: Record<string, "failed" | "invalid"> = {}): ExportBatchResult {
  const book = (workId: string, status: ExportedBook["status"]): ExportedBook => ({
    workId, status,
    path: status === "published" ? `C:/exports/${workId}.epub` : null,
    fileSizeBytes: status === "published" ? 2048 : null,
    error: status === "failed" ? "空き容量が足りません" : null,
    issues: status === "invalid" ? [{ severity: "error", code: "OPF", location: "content.opf", message: "目次が壊れています" }] : [],
  });
  return { books: [...written.map((id) => book(id, "published")), ...Object.entries(broken).map(([id, status]) => book(id, status))], canceled: false, skippedIds: [] };
}

function QueueProbe() {
  const { epubQueue, addToEpubQueue } = useWorkspace();
  return <><button onClick={() => addToEpubQueue("w-103")}>次の作品を追加</button><output aria-label="書き出し待ち">{epubQueue.join(",")}</output></>;
}

beforeEach(() => {
  clearCompletedOperations();
  dismissEpubRun();
  window.localStorage.clear();
  window.localStorage.setItem("piep.epub-queue", JSON.stringify(["w-101", "w-108"]));
  shelf.byIds.mockReset().mockImplementation(shelfWorks);
  window.location.hash = "#/epub";
  writeExportSettings({ ...readExportSettings(), outputDir: "C:/exports" });
  api.exportEpubBatch.mockReset();
  api.cancelEpubExport.mockReset();
  api.cancelEpubExport.mockResolvedValue(undefined);
  progressSubscription.listen.mockReset();
  progressSubscription.unlisten.mockReset();
  opener.openFilesystemPath.mockReset();
});

it("reports an output folder that can no longer be opened", async () => {
  api.exportEpubBatch.mockResolvedValue(batch(["w-101"], { "w-108": "failed" }));
  opener.openFilesystemPath.mockRejectedValue(new Error("folder missing"));
  const show = vi.spyOn(notifications, "show");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><ModalsProvider><QueryClientProvider client={client}><AppRouter><WorkspaceProvider><EpubPage /></WorkspaceProvider></AppRouter></QueryClientProvider></ModalsProvider></MantineProvider>);

  fireEvent.click(await screen.findByRole("button", { name: "2冊を書き出す" }));
  fireEvent.click(await screen.findByRole("button", { name: "フォルダーを開く" }));
  await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", title: "出力先を開けません", message: "folder missing" })));
  expect(opener.openFilesystemPath).toHaveBeenCalledWith("C:/exports");
  show.mockRestore();
});

it("keeps the successful export result visible after the queue empties", async () => {
  api.exportEpubBatch.mockResolvedValue(batch(["w-101", "w-108"]));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><ModalsProvider><QueryClientProvider client={client}><AppRouter><WorkspaceProvider><EpubPage /></WorkspaceProvider></AppRouter></QueryClientProvider></ModalsProvider></MantineProvider>);

  fireEvent.click(await screen.findByRole("button", { name: "2冊を書き出す" }));
  expect(await screen.findByText("2冊を書き出しました")).toBeInTheDocument();
  expect(await screen.findByRole("heading", { name: "書き出した本" })).toBeInTheDocument();
  expect(screen.getAllByText("完了")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "雨上がりの図書室でのEPUBを開く" }));
  expect(opener.openFilesystemPath).toHaveBeenCalledWith("C:/exports/w-101.epub");
  expect(screen.getByRole("button", { name: "フォルダーを開く" })).toBeInTheDocument();
});

it("marks failed EPUB batches as failed and retries only unfinished works", async () => {
  api.exportEpubBatch
    .mockResolvedValueOnce(batch(["w-101"], { "w-108": "failed" }))
    .mockResolvedValueOnce(batch(["w-108"]));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><ModalsProvider><QueryClientProvider client={client}><AppRouter><WorkspaceProvider><QueueProbe /><EpubPage /></WorkspaceProvider></AppRouter></QueryClientProvider></ModalsProvider></MantineProvider>);

  fireEvent.click(await screen.findByRole("button", { name: "2冊を書き出す" }));
  expect(await screen.findByText("1冊を書き出せませんでした")).toBeInTheDocument();
  expect(screen.getAllByText("空き容量が足りません")).toHaveLength(2);
  expect(screen.getByText("未完了")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "フォルダーを開く" })).toBeInTheDocument();
  const failedJob = getOperationJobs().find((job) => job.kind === "epub" && job.label === "2冊をEPUBへ書き出し");
  expect(failedJob).toMatchObject({ status: "failed", canRetry: true });
  expect(screen.getByLabelText("書き出し待ち")).toHaveTextContent(/^w-108$/);

  await act(async () => retryOperation(failedJob!.id));
  await waitFor(() => expect(api.exportEpubBatch).toHaveBeenCalledWith(expect.objectContaining({ workIds: ["w-108"] })));
  await waitFor(() => expect(screen.getByLabelText("書き出し待ち")).toHaveTextContent(/^$/));
  expect(getOperationJobs().find((job) => job.id === failedJob!.id)).toMatchObject({ status: "failed", canRetry: false });
  expect(getOperationJobs().find((job) => job.kind === "epub" && job.label === "1冊をEPUBへ書き出し")).toMatchObject({ status: "completed" });
  expect(progressSubscription.listen).toHaveBeenCalledTimes(2);
  expect(progressSubscription.unlisten).toHaveBeenCalledTimes(2);
});

it("uses the same operation ID for EPUB start and cancel", async () => {
  let finish!: (result: ExportBatchResult) => void;
  api.exportEpubBatch.mockReturnValue(new Promise<ExportBatchResult>((resolve) => { finish = resolve; }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><ModalsProvider><QueryClientProvider client={client}><AppRouter><WorkspaceProvider><EpubPage /></WorkspaceProvider></AppRouter></QueryClientProvider></ModalsProvider></MantineProvider>);

  fireEvent.click(await screen.findByRole("button", { name: "2冊を書き出す" }));
  await waitFor(() => expect(api.exportEpubBatch).toHaveBeenCalledOnce());
  const job = getOperationJobs().find((entry) => entry.kind === "epub" && entry.status === "running");
  expect(job).toBeDefined();
  expect(api.exportEpubBatch).toHaveBeenCalledWith(expect.objectContaining({ operationId: job!.id }));

  await act(async () => requestOperationCancel(job!.id));
  expect(api.cancelEpubExport).toHaveBeenCalledWith(job!.id);

  await act(async () => finish({ ...batch([]), canceled: true, skippedIds: ["w-101", "w-108"] }));
  await waitFor(() => expect(getOperationJobs().find((entry) => entry.id === job!.id)?.status).toBe("canceled"));
});

it("does not suggest opening an output folder when every EPUB fails", async () => {
  api.exportEpubBatch.mockResolvedValue(batch([], { "w-101": "failed", "w-108": "failed" }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><ModalsProvider><QueryClientProvider client={client}><AppRouter><WorkspaceProvider><EpubPage /></WorkspaceProvider></AppRouter></QueryClientProvider></ModalsProvider></MantineProvider>);

  fireEvent.click(await screen.findByRole("button", { name: "2冊を書き出す" }));
  expect(await screen.findByText("2冊を書き出せませんでした")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "フォルダーを開く" })).not.toBeInTheDocument();
});

it.each(["success", "failed", "invalid", "canceled"])("keeps later additions and unfinished works after a %s export", async (outcome) => {
  let finish!: (result: ExportBatchResult) => void;
  api.exportEpubBatch.mockReturnValue(new Promise<ExportBatchResult>((resolve) => { finish = resolve; }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><ModalsProvider><QueryClientProvider client={client}><AppRouter><WorkspaceProvider><QueueProbe /><EpubPage /></WorkspaceProvider></AppRouter></QueryClientProvider></ModalsProvider></MantineProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "2冊を書き出す" }));
  await waitFor(() => expect(api.exportEpubBatch).toHaveBeenCalledOnce());
  expect(api.exportEpubBatch).toHaveBeenCalledWith(expect.objectContaining({ workIds: ["w-101", "w-108"] }));

  fireEvent.click(screen.getByRole("button", { name: "次の作品を追加" }));
  await waitFor(() => expect(screen.getByLabelText("書き出し待ち")).toHaveTextContent("w-103"));
  expect(screen.getByRole("button", { name: "中止" })).toBeEnabled();
  await act(async () => finish({
    ...batch(outcome === "success" ? ["w-101", "w-108"] : ["w-101"], outcome === "failed" || outcome === "invalid" ? { "w-108": outcome } : {}),
    canceled: outcome === "canceled",
    skippedIds: outcome === "canceled" ? ["w-108"] : [],
  }));

  await waitFor(() => expect(screen.getByLabelText("書き出し待ち")).toHaveTextContent(outcome === "success" ? /^w-103$/ : /^w-108,w-103$/));
});

it("exports works of the shelf by their id, in queue order, and keeps a failed one queued", async () => {
  window.localStorage.setItem("piep.epub-queue", JSON.stringify(["w-101", "w-1", "w-108"]));
  shelf.byIds.mockImplementation(async (ids: string[]) => [...await shelfWorks(ids), { ...demoWorks[0], id: "w-1", shelf: true as const, title: "ライブラリの一冊" }]);
  api.exportEpubBatch.mockResolvedValue(batch(["w-101", "w-108"], { "w-1": "failed" }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><ModalsProvider><QueryClientProvider client={client}><AppRouter><WorkspaceProvider><EpubPage /><QueueProbe /></WorkspaceProvider></AppRouter></QueryClientProvider></ModalsProvider></MantineProvider>);

  fireEvent.click(await screen.findByRole("button", { name: "3冊を書き出す" }));
  await waitFor(() => expect(api.exportEpubBatch).toHaveBeenCalledWith(expect.objectContaining({ workIds: ["w-101", "w-1", "w-108"] })));
  expect(shelf.byIds).toHaveBeenCalledWith(["w-101", "w-1", "w-108"]);
  // 書けなかった棚の作品だけがキューに残る。
  await waitFor(() => expect(screen.getByLabelText("書き出し待ち")).toHaveTextContent(/^w-1$/));
});

it("shows each work's progress and keeps it after leaving the page", async () => {
  let finish!: (result: ExportBatchResult) => void;
  api.exportEpubBatch.mockReturnValue(new Promise<ExportBatchResult>((resolve) => { finish = resolve; }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = () => <MantineProvider><ModalsProvider><QueryClientProvider client={client}><AppRouter><WorkspaceProvider><EpubPage /></WorkspaceProvider></AppRouter></QueryClientProvider></ModalsProvider></MantineProvider>;
  const first = render(page());
  fireEvent.click(await screen.findByRole("button", { name: "2冊を書き出す" }));
  await waitFor(() => expect(progressSubscription.listen).toHaveBeenCalledOnce());
  const notify = progressSubscription.listen.mock.calls[0][1] as (event: { payload: unknown }) => void;
  const step = (phase: string, workId: string, currentIndex: number) => notify({ payload: { phase, workId, currentTitle: "作品の題", currentIndex, totalCount: 2, message: "" } });
  act(() => { step("converting", "w-101", 1); step("completed", "w-101", 1); step("converting", "w-108", 2); });
  expect(screen.getByText("2 / 2冊を書き出し中")).toBeInTheDocument();
  expect(screen.getByText("完了")).toBeInTheDocument();
  expect(screen.getByText("書き出し中")).toBeInTheDocument();

  first.unmount();
  render(page());
  expect(await screen.findByText("2 / 2冊を書き出し中")).toBeInTheDocument();
  await act(async () => finish(batch(["w-101", "w-108"])));
  expect(await screen.findByText("2冊を書き出しました")).toBeInTheDocument();
});

it("keeps every work queued when the export itself is refused", async () => {
  api.exportEpubBatch.mockRejectedValue(new Error("EPUBの書き出しはすでに実行中です"));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><ModalsProvider><QueryClientProvider client={client}><AppRouter><WorkspaceProvider><QueueProbe /><EpubPage /></WorkspaceProvider></AppRouter></QueryClientProvider></ModalsProvider></MantineProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "2冊を書き出す" }));
  expect(await screen.findByText("EPUBを書き出せませんでした")).toBeInTheDocument();
  expect(screen.getByLabelText("書き出し待ち")).toHaveTextContent(/^w-101,w-108$/);
  expect(screen.getByRole("button", { name: "2冊を書き出す" })).toBeEnabled();
});
