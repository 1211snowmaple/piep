import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("operation history", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    vi.resetModules();
  });

  afterEach(() => {
    // モジュールを読み直しても、前の操作の遅延保存は残る。次の試験に持ち越さない。
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("保存元の URL を含む履歴は読み込み時に詳細を消す", async () => {
    const key = "piep.operation-history";
    const api = await import("./operationJobs");
    api.startOperation({ kind: "save", label: "保存" }).complete();
    const stored = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    stored[0].detail = "取得元 · https://example.invalid/path?private=value#fragment";
    window.localStorage.setItem(key, JSON.stringify(stored));
    vi.resetModules();
    const reloaded = await import("./operationJobs");
    expect(reloaded.getOperationJobs()[0].detail).toBeNull();
    expect(window.localStorage.getItem(key)).not.toMatch(/private|fragment/);
  });

  it("収まらない履歴は、記録を短くして残す", async () => {
    const api = await import("./operationJobs");
    const operation = api.startOperation({ kind: "epub", label: "書き出し" });
    for (let index = 0; index < 100; index += 1) operation.log(`${index}冊目`);
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    try {
      operation.complete();
    } finally {
      write.mockRestore();
    }
    const stored = JSON.parse(window.localStorage.getItem("piep.operation-history") ?? "[]");
    expect(stored[0].status).toBe("completed");
  });

  it("records progress, completion and logs", async () => {
    const api = await import("./operationJobs");
    const operation = api.startOperation({
      kind: "epub",
      label: "3冊を書き出す",
      total: 3,
    });
    operation.progress(2, 3, "2冊目を生成中");
    operation.complete();
    const job = api.getOperationJobs()[0];
    expect(job).toMatchObject({
      kind: "epub",
      status: "completed",
      current: 3,
      total: 3,
    });
    expect(job.logs.map((log) => log.message)).toContain("2冊目を生成中");
  });

  it("routes cancellation to the active operation", async () => {
    const api = await import("./operationJobs");
    const cancel = vi.fn();
    const operation = api.startOperation({
      kind: "save",
      label: "保存",
      onCancel: cancel,
    });
    await api.requestOperationCancel(operation.id);
    expect(cancel).toHaveBeenCalledOnce();
    expect(operation.isCancelRequested()).toBe(true);
    operation.cancel();
    expect(api.getOperationJobs()[0].status).toBe("canceled");
  });

  it("keeps every progress log instead of silently dropping entries at 100", async () => {
    const api = await import("./operationJobs");
    const operation = api.startOperation({
      kind: "save",
      label: "164件を保存",
      total: 164,
    });
    for (let current = 1; current <= 164; current += 1)
      operation.progress(current, 164, `${current}件目`);
    expect(api.getOperationJobs()[0].logs).toHaveLength(165);
    expect(api.getOperationJobs()[0].logs[1].message).toBe("1件目");
  });

  it("clears a rejected cancel request so the operation can continue", async () => {
    const api = await import("./operationJobs");
    const operation = api.startOperation({
      kind: "save",
      label: "保存",
      onCancel: vi.fn().mockRejectedValue(new Error("worker refused")),
    });
    await api.requestOperationCancel(operation.id);
    expect(operation.isCancelRequested()).toBe(false);
    expect(api.getOperationJobs()[0]).toMatchObject({
      status: "running",
      canCancel: true,
    });
  });

  it("keeps failed jobs retryable during the session", async () => {
    const api = await import("./operationJobs");
    const retry = vi.fn();
    const operation = api.startOperation({
      kind: "backup",
      label: "バックアップ",
      onRetry: retry,
    });
    operation.fail(new Error("disk full"));
    await api.retryOperation(operation.id);
    expect(retry).toHaveBeenCalledOnce();
    await api.retryOperation(operation.id);
    expect(retry).toHaveBeenCalledOnce();
  });

  it("keeps a failed job retryable when starting its retry rejects", async () => {
    const api = await import("./operationJobs");
    const retry = vi.fn().mockRejectedValueOnce(new Error("start failed")).mockResolvedValueOnce(undefined);
    const operation = api.startOperation({ kind: "backup", label: "バックアップ", onRetry: retry });
    operation.fail(new Error("disk full"));

    await expect(api.retryOperation(operation.id)).rejects.toThrow("start failed");
    expect(api.getOperationJobs()[0]).toMatchObject({ status: "failed", canRetry: true });
    const logs = api.getOperationJobs()[0].logs;
    expect(logs[logs.length - 1]?.message).toBe("start failed");

    await api.retryOperation(operation.id);
    expect(retry).toHaveBeenCalledTimes(2);
    expect(api.getOperationJobs()[0]).toMatchObject({ status: "failed", canRetry: false });
  });

  it("never starts a retry while the original operation is running", async () => {
    const api = await import("./operationJobs");
    const retry = vi.fn();
    const operation = api.startOperation({ kind: "backup", label: "large backup", onRetry: retry });

    expect(api.getOperationJobs()[0]).toMatchObject({ status: "running", canRetry: false });
    await api.retryOperation(operation.id);
    expect(retry).not.toHaveBeenCalled();
    expect(api.getOperationJobs()[0].logs).toHaveLength(1);

    operation.fail(new Error("disk full"));
    expect(api.getOperationJobs()[0]).toMatchObject({ status: "failed", canRetry: true });
    await api.retryOperation(operation.id);
    expect(retry).toHaveBeenCalledOnce();
  });

  it("does not claim a reloaded backup stopped or can resume from completed works", async () => {
    const api = await import("./operationJobs");
    api.startOperation({ kind: "backup", label: "large backup" });
    vi.resetModules();

    const reloaded = await import("./operationJobs");
    const job = reloaded.getOperationJobs()[0];
    const lastLog = job.logs[job.logs.length - 1];
    expect(job).toMatchObject({ status: "interrupted", finishedAt: null, canRetry: false });
    expect(lastLog?.message).toContain("書き出しは続いている可能性");
    expect(lastLog?.message).not.toContain("続きから進みます");
  });

  it("batches high-frequency progress persistence while keeping in-memory state immediate", async () => {
    const writes = vi.spyOn(window.localStorage, "setItem");
    const api = await import("./operationJobs");
    const operation = api.startOperation({
      kind: "epub",
      label: "大量書き出し",
      total: 1_000,
    });
    expect(writes).toHaveBeenCalledTimes(1);

    for (let current = 1; current <= 100; current += 1)
      operation.progress(current, 1_000);
    expect(api.getOperationJobs()[0].current).toBe(100);
    expect(writes).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(api.OPERATION_HISTORY_PERSIST_DELAY_MS);
    expect(writes).toHaveBeenCalledTimes(2);
    writes.mockRestore();
  });

  it("flushes a terminal state and cancels a pending progress write", async () => {
    const writes = vi.spyOn(window.localStorage, "setItem");
    const api = await import("./operationJobs");
    const operation = api.startOperation({
      kind: "save",
      label: "保存",
      total: 10,
    });
    operation.progress(5);
    operation.complete();

    expect(writes).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    expect(writes).toHaveBeenCalledTimes(2);
    expect(
      JSON.parse(
        window.localStorage.getItem("piep.operation-history") ?? "[]",
      )[0],
    ).toMatchObject({ status: "completed", current: 10 });
    writes.mockRestore();
  });
});
