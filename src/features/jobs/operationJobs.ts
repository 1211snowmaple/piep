import { useSyncExternalStore } from "react";
import { notifications } from "@mantine/notifications";
import { OPERATION_JOBS_CEILING, operationJobsKept } from "@/lib/advancedSettings";

export type OperationKind =
  "save" | "update" | "epub" | "backup" | "restore" | "search" | "maintenance";
export type OperationStatus =
  | "queued"
  | "running"
  | "canceling"
  | "canceled"
  | "completed"
  | "failed"
  | "paused"
  | "interrupted";
type OperationLogLevel = "info" | "success" | "warn" | "error";

interface OperationLog {
  id: string;
  level: OperationLogLevel;
  message: string;
  createdAt: string;
}

export interface OperationJob {
  id: string;
  kind: OperationKind;
  label: string;
  detail: string | null;
  status: OperationStatus;
  current: number;
  total: number | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  canCancel: boolean;
  canRetry: boolean;
  logs: OperationLog[];
  /** 棚のジョブと同じ操作を一覧で二重に表示しないための識別子。 */
  externalJobId?: string | null;
}

interface StartOperationOptions {
  kind: OperationKind;
  label: string;
  detail?: string | null;
  total?: number | null;
  onCancel?: () => void | Promise<void>;
  onRetry?: () => void | Promise<void>;
}

export interface OperationController {
  id: string;
  progress: (current: number, total?: number | null, message?: string) => void;
  log: (message: string, level?: OperationLogLevel) => void;
  complete: (message?: string) => void;
  fail: (error: unknown) => void;
  pause: (message?: string) => void;
  cancel: (message?: string) => void;
  isCancelRequested: () => boolean;
  linkExternalJob: (jobId: string) => void;
}

const STORAGE_KEY = "piep.operation-history";
// 残す件数は詳細設定の「処理の記録を残す件数」（既定 100 件）。
// 画面中は全件を保持するが、localStorage は容量が有限なので、再起動後に
// 復元する履歴だけはDBの更新ジョブと同じ2000件までに抑える。
const MAX_PERSISTED_LOGS = 2_000;
export const OPERATION_HISTORY_PERSIST_DELAY_MS = 250;
const listeners = new Set<() => void>();
const cancelHandlers = new Map<string, () => void | Promise<void>>();
const retryHandlers = new Map<string, () => void | Promise<void>>();
const cancelRequests = new Set<string>();

function pruneDetachedHandlers() {
  const retained = new Set(jobs.map((job) => job.id));
  for (const jobId of cancelHandlers.keys())
    if (!retained.has(jobId)) cancelHandlers.delete(jobId);
  for (const jobId of retryHandlers.keys())
    if (!retained.has(jobId)) retryHandlers.delete(jobId);
  for (const jobId of cancelRequests)
    if (!retained.has(jobId)) cancelRequests.delete(jobId);
}

function now() {
  return new Date().toISOString();
}
function id() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `op-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function historyDetail(kind: OperationKind, detail?: string | null): string | null {
  if (kind === "save" && detail && /https?:\/\//i.test(detail)) return null;
  return detail ?? null;
}

function loadJobs(): OperationJob[] {
  try {
    const store = storage();
    const raw = store?.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const loaded = parsed.filter((job): job is OperationJob =>
      Boolean(
        job && typeof job.id === "string" && typeof job.label === "string",
      ),
    );
    let sanitized = false;
    for (const job of loaded) {
      const detail = historyDetail(job.kind, job.detail);
      if (job.detail !== detail) {
        job.detail = detail;
        sanitized = true;
      }
    }
    if (sanitized) {
      try {
        store?.setItem(STORAGE_KEY, JSON.stringify(loaded));
      } catch {
        // 書き換えられなくても、詳細を除いた履歴は表示する。
      }
    }
    const loadedAt = now();
    // 読み込むのは詳細設定より先（このファイルを読み込んだ時点）なので、ここでは設定の上限まで残す。
    // 今の件数で切ると、件数を増やした人の記録が起動のたびに既定の件数へ削られる。
    return loaded.slice(0, OPERATION_JOBS_CEILING).map((job) => {
      if (
        job.status !== "queued" &&
        job.status !== "running" &&
        job.status !== "canceling"
      ) {
        return { ...job, canCancel: false, canRetry: false };
      }
      return {
        ...job,
        status: "interrupted" as const,
        canCancel: false,
        canRetry: false,
        // 画面を読み直した後も裏側の処理が続く場合がある。
        finishedAt: null,
        updatedAt: loadedAt,
        logs: [
          ...(job.logs ?? []),
          {
            id: id(),
            level: "warn" as const,
            message: job.kind === "backup"
              ? "画面の再読込で進行状況を追跡できません。バックアップの書き出しは続いている可能性があります。保存先の管理ファイル（JSON）と分割ZIPファイルを確認し、未完成の場合だけ新しく書き出してください"
              : "画面の再読込で進行状況を追跡できません。処理が続いている可能性があります。結果を確認してから、必要な場合だけ操作をやり直してください",
            createdAt: loadedAt,
          },
        ],
      };
    });
  } catch {
    return [];
  }
}

let jobs = loadJobs();
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function writePersistedJobs() {
  // 保存領域に収まらなければ、履歴ごと失う代わりに一件ずつの記録を短くして書き直す。
  for (let kept = MAX_PERSISTED_LOGS; kept >= 1; kept = Math.floor(kept / 4)) {
    try {
      const persisted = keptJobs(jobs).map((job) => ({
        ...job,
        logs: job.logs.slice(-kept),
      }));
      storage()?.setItem(STORAGE_KEY, JSON.stringify(persisted));
      return;
    } catch {
      // 保存領域が使えなくても、操作と画面内の履歴は使えるようにする。
    }
  }
}

/** 古い履歴から落とす。続いている仕事は、更新が無くても一覧と中止の口を残す。 */
function keptJobs(all: OperationJob[]): OperationJob[] {
  const limit = operationJobsKept();
  return all.filter((job, index) => index < limit || job.status === "running" || job.status === "canceling");
}

function persistNow() {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  writePersistedJobs();
}

function schedulePersist() {
  if (persistTimer !== null) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    writePersistedJobs();
  }, OPERATION_HISTORY_PERSIST_DELAY_MS);
}

function emit(persistence: "debounced" | "immediate" = "debounced") {
  if (persistence === "immediate") persistNow();
  else schedulePersist();
  listeners.forEach((listener) => listener());
}

function updateJob(
  jobId: string,
  updater: (job: OperationJob) => OperationJob,
  persistence: "debounced" | "immediate" = "debounced",
) {
  jobs = keptJobs(jobs
    .map((job) => (job.id === jobId ? updater(job) : job))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
  pruneDetachedHandlers();
  emit(persistence);
}

function appendLog(
  job: OperationJob,
  message: string,
  level: OperationLogLevel,
): OperationJob {
  if (!message.trim()) return job;
  return {
    ...job,
    logs: [
      ...job.logs,
      { id: id(), level, message: message.trim(), createdAt: now() },
    ],
  };
}

export function startOperation(
  options: StartOperationOptions,
): OperationController {
  const createdAt = now();
  const jobId = id();
  const job: OperationJob = {
    id: jobId,
    kind: options.kind,
    label: options.label,
    detail: historyDetail(options.kind, options.detail),
    status: "running",
    current: 0,
    total: options.total ?? null,
    startedAt: createdAt,
    updatedAt: createdAt,
    finishedAt: null,
    canCancel: Boolean(options.onCancel),
    // Keep the handler for a possible failure, but never offer a second run
    // while the first one is still writing files.
    canRetry: false,
    logs: [
      { id: id(), level: "info", message: "処理を開始しました", createdAt },
    ],
  };
  jobs = keptJobs([job, ...jobs]);
  pruneDetachedHandlers();
  if (options.onCancel) cancelHandlers.set(jobId, options.onCancel);
  if (options.onRetry) retryHandlers.set(jobId, options.onRetry);
  // Persist the job before background progress starts. High-frequency updates
  // below are batched, while terminal states are flushed synchronously.
  emit("immediate");

  const finish = (
    status: "completed" | "failed" | "canceled" | "paused",
    message: string,
    level: OperationLogLevel,
  ) => {
    const at = now();
    updateJob(
      jobId,
      (current) => ({
        ...appendLog(current, message, level),
        status,
        current:
          status === "completed" && current.total !== null
            ? current.total
            : current.current,
        updatedAt: at,
        finishedAt: at,
        canCancel: false,
        canRetry: status === "failed" && retryHandlers.has(jobId),
      }),
      "immediate",
    );
    cancelHandlers.delete(jobId);
    cancelRequests.delete(jobId);
    if (status !== "failed") retryHandlers.delete(jobId);
  };

  return {
    id: jobId,
    progress: (current, total, message) =>
      updateJob(jobId, (job) => ({
        ...appendLog(job, message ?? "", "info"),
        current: Math.max(0, Math.trunc(current)),
        total:
          total === undefined
            ? job.total
            : total === null
              ? null
              : Math.max(0, Math.trunc(total)),
        updatedAt: now(),
      })),
    log: (message, level = "info") =>
      updateJob(jobId, (job) => ({
        ...appendLog(job, message, level),
        updatedAt: now(),
      })),
    complete: (message = "処理が完了しました") =>
      finish("completed", message, "success"),
    fail: (error) =>
      finish(
        "failed",
        error instanceof Error ? error.message : String(error),
        "error",
      ),
    pause: (message = "処理を中断しました") =>
      finish("paused", message, "warn"),
    cancel: (message = "処理をキャンセルしました") =>
      finish("canceled", message, "warn"),
    isCancelRequested: () => cancelRequests.has(jobId),
    linkExternalJob: (externalJobId) =>
      updateJob(
        jobId,
        (job) => ({ ...job, externalJobId, updatedAt: now() }),
        "immediate",
      ),
  };
}

export async function requestOperationCancel(jobId: string): Promise<void> {
  const handler = cancelHandlers.get(jobId);
  if (!handler) return;
  cancelRequests.add(jobId);
  updateJob(
    jobId,
    (job) => ({
      ...appendLog(job, "キャンセルを要求しました", "warn"),
      status: "canceling",
      canCancel: false,
      updatedAt: now(),
    }),
    "immediate",
  );
  try {
    await handler();
  } catch (error) {
    cancelRequests.delete(jobId);
    updateJob(
      jobId,
      (job) => ({
        ...appendLog(
          job,
          error instanceof Error ? error.message : String(error),
          "error",
        ),
        status: "running",
        canCancel: true,
        updatedAt: now(),
      }),
      "immediate",
    );
  }
}

export async function retryOperation(jobId: string): Promise<void> {
  const job = jobs.find((entry) => entry.id === jobId);
  if (job?.status !== "failed" || !job.canRetry) return;
  const handler = retryHandlers.get(jobId);
  if (!handler) return;
  // A retry is a new execution with its own duration and logs. Keep the failed
  // attempt immutable so diagnostics do not lose the original failure.
  updateJob(
    jobId,
    (job) => ({
      ...appendLog(job, "新しい操作として再試行しました", "info"),
      canRetry: false,
      updatedAt: now(),
    }),
    "immediate",
  );
  retryHandlers.delete(jobId);
  try {
    await handler();
  } catch (error) {
    // A rejected start did not create a usable retry. Keep the original
    // action available and let the caller show the failure to the user.
    retryHandlers.set(jobId, handler);
    updateJob(
      jobId,
      (job) => ({
        ...appendLog(job, error instanceof Error ? error.message : String(error), "error"),
        canRetry: true,
        updatedAt: now(),
      }),
      "immediate",
    );
    throw error;
  }
}

export function clearCompletedOperations(): void {
  const active = new Set<OperationStatus>(["queued", "running", "canceling"]);
  for (const job of jobs) {
    if (!active.has(job.status)) {
      cancelHandlers.delete(job.id);
      cancelRequests.delete(job.id);
      retryHandlers.delete(job.id);
    }
  }
  jobs = jobs.filter((job) => active.has(job.status));
  emit("immediate");
}

export function getOperationJobs(): OperationJob[] {
  return jobs;
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function useOperationJobs(): OperationJob[] {
  return useSyncExternalStore(subscribe, getOperationJobs, getOperationJobs);
}

/**
 * ジョブへの指示が届かなかったことを、黙って落とさない。
 *
 * 一時停止・再開・中止・やり直しは `invoke` の薄い包みで、失敗しても例外が
 * どこにも受け取られていなかった。押しても**何も起きない**のと、押したのに
 * 効いていないのは、画面の上では見分けがつかない。
 */
export function reportJobAction(action: Promise<unknown>, title: string): void {
  void action.catch((error) => {
    notifications.show({
      color: "red",
      title,
      message: error instanceof Error ? error.message : String(error),
    });
  });
}
