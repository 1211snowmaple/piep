import { act, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import type { UpdateJobStatus } from "@/services/updateJobApi";
import { isUpdateJobActive } from "./updateJobs";

const api = vi.hoisted(() => ({
  jobs: vi.fn(),
  connection: vi.fn(),
  repair: vi.fn(),
  getJob: vi.fn(),
}));
vi.mock("@/services/dbApi", () => ({ isTauriRuntime: () => true }));
vi.mock("@/services/authApi", () => ({ getConnectionStatus: api.connection }));
vi.mock("@/services/updateJobApi", () => ({
  listUpdateJobsCommand: api.jobs,
  startIncompleteSaveRepairCommand: api.repair,
  getUpdateJobCommand: api.getJob,
}));
import { REPAIR_BATCH_SIZE, startIncompleteSaveRepair, useIncompleteSaveRepair } from "./repairIncompleteSaves";

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  api.jobs.mockResolvedValue([]);
  api.connection.mockResolvedValue({ pixiv: { name: "利用者", webSession: true }, fanbox: null });
  api.repair.mockResolvedValue({ jobId: "repair-job", status: "running" });
});

it("requests a repair batch through a single IPC", async () => {
  expect((await startIncompleteSaveRepair()).job?.jobId).toBe("repair-job");
  expect(api.repair).toHaveBeenCalledExactlyOnceWith(REPAIR_BATCH_SIZE);

  api.repair.mockResolvedValueOnce(null);
  expect(await startIncompleteSaveRepair()).toEqual({ waiting: false });
});

it("waits for an existing download job instead of adding background traffic", async () => {
  api.jobs.mockResolvedValue([{ status: "running" }]);
  expect(await startIncompleteSaveRepair()).toEqual({ waiting: true });
  expect(api.connection).not.toHaveBeenCalled();
  expect(api.repair).not.toHaveBeenCalled();
});

const jobStatuses = {
  queued: true, running: true, canceling: true, paused: false,
  auth_required: true, canceled: false, completed: false, failed: false,
} satisfies Record<UpdateJobStatus, boolean>;

it.each(Object.entries(jobStatuses))("状態が %s のとき、稼働中または再接続待ちなら補完を待つ", async (status, waiting) => {
  api.jobs.mockResolvedValue([{ status }]);
  const result = await startIncompleteSaveRepair();
  expect(result.waiting).toBe(waiting);
  expect(result.waiting).toBe(isUpdateJobActive(status as UpdateJobStatus) || status === "auth_required");
  expect(api.repair).toHaveBeenCalledTimes(waiting ? 0 : 1);
});

it("waits for a connection before requesting repairs", async () => {
  api.connection.mockResolvedValue({ pixiv: null, fanbox: null });
  expect(await startIncompleteSaveRepair()).toEqual({ waiting: true });
  expect(api.repair).not.toHaveBeenCalled();
});

it("does not queue a repair after its owner has unmounted", async () => {
  expect(await startIncompleteSaveRepair(() => false)).toEqual({ waiting: false });
  expect(api.repair).not.toHaveBeenCalled();
});

it("coalesces concurrent startup requests into one durable job", async () => {
  const [a, b] = await Promise.all([startIncompleteSaveRepair(), startIncompleteSaveRepair()]);
  expect(a.job?.jobId).toBe(b.job?.jobId);
  expect(api.repair).toHaveBeenCalledOnce();
});

it("works through a large backlog in short jobs with a pause between them", async () => {
  vi.useFakeTimers();
  let remaining = REPAIR_BATCH_SIZE + 3;
  const batchSizes: number[] = [];
  api.repair.mockImplementation(async (limit: number) => {
    if (remaining === 0) return null;
    const size = Math.min(limit, remaining);
    batchSizes.push(size);
    remaining -= size;
    return { jobId: "repair-job", status: "running" };
  });
  api.getJob.mockResolvedValue({ jobId: "repair-job", status: "completed" });
  const client = new QueryClient();
  const hook = renderHook(() => useIncompleteSaveRepair(), {
    wrapper: ({ children }) => createElement(QueryClientProvider, { client }, children),
  });
  try {
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(api.repair).toHaveBeenCalledOnce();
    expect(batchSizes).toEqual([REPAIR_BATCH_SIZE]);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(api.repair).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(api.repair).toHaveBeenCalledTimes(2);
    expect(batchSizes).toEqual([REPAIR_BATCH_SIZE, 3]);
  } finally {
    hook.unmount();
    vi.useRealTimers();
  }
});
