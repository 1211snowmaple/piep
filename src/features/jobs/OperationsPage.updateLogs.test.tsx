import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { notifications } from "@mantine/notifications";
import type { UpdateJobSnapshot } from "@/services/updateJobApi";

const mocks = vi.hoisted(() => ({
  getJob: vi.fn(),
  selectJob: vi.fn(),
  loadJobs: vi.fn().mockResolvedValue(undefined),
  clearFinished: vi.fn().mockResolvedValue(undefined),
  clearCompleted: vi.fn(),
  pause: vi.fn(),
  jobs: null as UpdateJobSnapshot[] | null,
  loading: false,
  loadError: null as unknown,
}));

const latest: UpdateJobSnapshot = {
  jobId: "save-history-1",
  status: "completed",
  scope: "save",
  mode: "save",
  totals: 2,
  processed: 2,
  candidateCount: 0,
  savedCount: 2,
  errorCount: 0,
  activeLabel: "完了しました",
  startedAt: "2026-08-29T00:00:00Z",
  updatedAt: "2026-08-29T00:01:00Z",
  finishedAt: "2026-08-29T00:01:00Z",
  logs: [
    {
      id: 6,
      logType: "success",
      message: "新しいログ",
      createdAt: "2026-08-29T00:01:00Z",
    },
  ],
  candidates: [],
  nextCandidateCursor: null,
  previousLogCursor: 5,
};

vi.mock("@/services/dbApi", () => ({ isTauriRuntime: () => true }));
// 差し替えるのは**画面が呼ぶ入口だけ**にする。状態の見分け方や色の対応表まで
// ここへ書き写すと、本体を直したときにテストだけが古い答えを持ちつづける。
vi.mock("@/features/updates/updateJobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/updates/updateJobs")>()),
  useUpdateJobs: () => ({
    jobs: mocks.jobs ?? [latest],
    activeSnapshot: null,
    loading: mocks.loading,
    loadError: mocks.loadError,
    loadJobs: mocks.loadJobs,
    selectJob: mocks.selectJob,
    pause: mocks.pause,
    resume: vi.fn(),
    cancel: vi.fn(),
  }),
}));
vi.mock("@/services/updateJobApi", () => ({
  clearFinishedUpdateJobsCommand: mocks.clearFinished,
  getUpdateJobCommand: mocks.getJob,
}));
vi.mock("./operationJobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./operationJobs")>()),
  clearCompletedOperations: mocks.clearCompleted,
  useOperationJobs: () => [{
    id: "profile-repair",
    kind: "maintenance",
    label: "作者・シリーズ情報を修復",
    detail: "残件を確認しています",
    status: "running",
    current: 28,
    total: 102,
    startedAt: "2026-08-28T23:00:00Z",
    updatedAt: "2026-08-28T23:30:00Z",
    finishedAt: null,
    canCancel: true,
    canRetry: false,
    logs: [],
  }],
}));

import { AppRouter } from "@/app/router";
import OperationsPage from "./OperationsPage";

describe("OperationsPage update-job logs", () => {
  it("reports a failed pause command without claiming the job changed", async () => {
    mocks.jobs = [{ ...latest, status: "running" }];
    mocks.pause.mockRejectedValueOnce(new Error("IPC unavailable"));
    mocks.loadJobs.mockClear();
    const show = vi.spyOn(notifications, "show").mockImplementation(() => "notification-id");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MantineProvider>
        <QueryClientProvider client={client}>
          <AppRouter><OperationsPage /></AppRouter>
        </QueryClientProvider>
      </MantineProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "2作品の保存を一時停止" }));
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({
      title: "一時停止できません",
      message: "IPC unavailable",
    })));
    expect(mocks.loadJobs).not.toHaveBeenCalled();
    mocks.jobs = null;
    show.mockRestore();
  });

  it("keeps local history when deleting persistent jobs fails", async () => {
    mocks.clearFinished.mockRejectedValueOnce(new Error("database unavailable"));
    mocks.clearFinished.mockClear();
    mocks.clearCompleted.mockClear();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <MantineProvider>
        <ModalsProvider>
          <QueryClientProvider client={client}>
            <AppRouter><OperationsPage /></AppRouter>
          </QueryClientProvider>
        </ModalsProvider>
      </MantineProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "完了した履歴を削除" }));
    expect(mocks.clearFinished).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "履歴を削除" }));
    await waitFor(() => expect(mocks.clearFinished).toHaveBeenCalled());
    expect(mocks.clearCompleted).not.toHaveBeenCalled();
  });

  it("記録を読めないときは、理由を出して件数を言わない", () => {
    mocks.jobs = [];
    mocks.loadError = new Error("database unavailable");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MantineProvider>
        <QueryClientProvider client={client}>
          <AppRouter><OperationsPage /></AppRouter>
        </QueryClientProvider>
      </MantineProvider>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("database unavailable");
    // 端末の操作だけを数えた「1」を、全体の件数として見せない。
    expect(screen.getByRole("tab", { name: "すべて" })).toBeInTheDocument();
    expect(screen.getByText("処理の記録を読み込めませんでした")).toBeInTheDocument();
    mocks.loadJobs.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "再試行" }));
    expect(mocks.loadJobs).toHaveBeenCalled();
    mocks.jobs = null;
    mocks.loadError = null;
  });

  it("shows active maintenance before older persisted save jobs", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <MantineProvider>
        <QueryClientProvider client={client}>
          <AppRouter><OperationsPage /></AppRouter>
        </QueryClientProvider>
      </MantineProvider>,
    );

    const repair = screen.getByText("作者・シリーズ情報を修復").closest("li")!;
    const save = screen.getByText("2作品の保存").closest("li");
    expect(save).not.toBeNull();
    expect(repair.compareDocumentPosition(save!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows persistent job logs and pages backward beyond the first page", async () => {
    mocks.selectJob.mockResolvedValue(latest);
    mocks.getJob.mockResolvedValue({
      ...latest,
      logs: [
        {
          id: 4,
          logType: "warn",
          message: "以前のログ",
          createdAt: "2026-08-28T23:59:00Z",
        },
      ],
      previousLogCursor: null,
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <MantineProvider>
        <QueryClientProvider client={client}>
          <AppRouter><OperationsPage /></AppRouter>
        </QueryClientProvider>
      </MantineProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "2作品の保存の記録を見る" }));
    expect(await screen.findByText("新しいログ")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "以前の記録を読み込む" }),
    );
    expect(await screen.findByText("以前のログ")).toBeInTheDocument();
    expect(mocks.getJob).toHaveBeenCalledWith("save-history-1", null, 5);
  });
});
