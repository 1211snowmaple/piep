import { useSyncExternalStore } from "react";
import { notifications } from "@mantine/notifications";
import type { EpubQueueId } from "@/app/WorkspaceContext";
import { getOperationJobs, startOperation } from "@/features/jobs/operationJobs";
import { errorMessage } from "@/lib/format";
import { cancelEpubExport, exportEpubBatch } from "@/services/epubApi";
import { onTauriEvent } from "@/services/eventBus";
import { getIpc } from "@/services/ipc";
import type { ExportBatchResult, ExportedBook, ExportProgress } from "@/types/epub";
import type { ShelfEntry } from "@/types/library";
import { toCompressOptions, type EpubExportSettings } from "./exportSettings";

/**
 * EPUB のまとめての書き出し。
 *
 * 進み具合と結果を画面の外に置く。数百冊の書き出しは長く、ほかの画面へ行って戻ると、
 * 何冊まで進んだのかも、どの本が書けなかったのかも分からなくなっていた。
 */

export type ExportRowState = "waiting" | "running" | ExportedBook["status"];

export interface ExportRun {
  jobId: string;
  outputDir: string;
  works: ShelfEntry[];
  /** 終わった後は、試していない作品には印が無い。 */
  states: Record<EpubQueueId, ExportRowState>;
  /** いま作っている本の題。 */
  current: string;
  /** 終わっていれば、その時刻。 */
  finishedAt: string | null;
  books: Record<EpubQueueId, ExportedBook>;
  canceled: boolean;
  /** 一冊も始められなかった理由。 */
  error: string | null;
}

/** 最後に本を置いたときの控え。起動し直しても、どこへ何冊出したかを言える。 */
export interface LastExport {
  at: string;
  count: number;
  outputDir: string;
}

export type EpubExportRequest = EpubExportSettings & { works: ShelfEntry[] };

const LAST_EXPORT_KEY = "piep.epub-last-export";

let run: ExportRun | null = null;
const listeners = new Set<() => void>();

function setRun(next: ExportRun | null) {
  run = next;
  for (const listener of listeners) listener();
}

function patchRun(jobId: string, change: (current: ExportRun) => Partial<ExportRun>) {
  if (run?.jobId === jobId) setRun({ ...run, ...change(run) });
}

export function useEpubRun(): ExportRun | null {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => run, () => run);
}

/** 終わった書き出しの一覧を片付ける。書き出した本はそのまま。 */
export function dismissEpubRun() {
  if (run?.finishedAt) setRun(null);
}

export function readLastExport(): LastExport | null {
  try {
    const value = JSON.parse(localStorage.getItem(LAST_EXPORT_KEY) ?? "null") as Partial<LastExport> | null;
    if (!value || typeof value.at !== "string" || typeof value.count !== "number" || typeof value.outputDir !== "string") return null;
    return { at: value.at, count: value.count, outputDir: value.outputDir };
  } catch {
    return null;
  }
}

function writeLastExport(value: LastExport) {
  try {
    localStorage.setItem(LAST_EXPORT_KEY, JSON.stringify(value));
  } catch {
    // 控えが残らなくても、書き出しは済んでいる。
  }
}

/** 書けなかった作品だけを、処理状況から書き出し直すための控え。 */
const retryWorks = new Map<string, ShelfEntry[]>();

function applyProgress(jobId: string, { phase, workId, currentTitle }: ExportProgress) {
  if (!workId) return;
  const state: ExportRowState | null = phase === "converting" ? "running" : phase === "completed" ? "published" : phase === "failed" ? "failed" : null;
  if (!state) return;
  patchRun(jobId, (current) => ({ current: currentTitle, states: { ...current.states, [workId]: state } }));
}

/** `dequeue` は、もう書き出さなくてよい作品をキューから外す。 */
export async function startEpubExport(request: EpubExportRequest, dequeue: (ids: EpubQueueId[]) => void): Promise<void> {
  if (run && !run.finishedAt) {
    notifications.show({ color: "yellow", message: "書き出しの途中です。終わってから、もう一度押してください" });
    return;
  }
  const { works, ...settings } = request;
  const native = !getIpc().isPreview;
  const retained = new Set(getOperationJobs().map((job) => job.id));
  for (const jobId of retryWorks.keys()) if (!retained.has(jobId)) retryWorks.delete(jobId);

  const operation = startOperation({
    kind: "epub",
    label: `${works.length}冊をEPUBへ書き出し`,
    detail: settings.outputDir,
    total: works.length,
    onRetry: () => {
      const again = retryWorks.get(operation.id) ?? works;
      retryWorks.delete(operation.id);
      return startEpubExport({ ...settings, works: again }, dequeue);
    },
    // 作りかけの一冊は書き切ってから止まるので、半端な EPUB は残らない。
    onCancel: native ? () => cancelEpubExport(operation.id) : undefined,
  });
  setRun({
    jobId: operation.id,
    outputDir: settings.outputDir,
    works,
    states: Object.fromEntries(works.map((work) => [work.id, "waiting"])),
    current: "",
    finishedAt: null,
    books: {},
    canceled: false,
    error: null,
  });

  let unlisten: (() => void) | undefined;
  try {
    unlisten = await onTauriEvent<ExportProgress>("epub-export-progress", ({ payload }) => {
      operation.progress(payload.currentIndex, payload.totalCount, payload.message);
      applyProgress(operation.id, payload);
    });
  } catch (error) {
    operation.log(`EPUBの進み具合を受け取れません: ${errorMessage(error)}`, "warn");
  }

  try {
    const result = await exportEpubBatch<ExportBatchResult>({
      operationId: operation.id,
      workIds: works.map((work) => work.id),
      templateName: settings.templateName,
      outputDir: settings.outputDir,
      writingMode: settings.writingMode,
      compressOptions: toCompressOptions(settings.compression),
    });
    const books = Object.fromEntries(result.books.map((book) => [book.workId, book]));
    // 書けなかった作品、検査を通らなかった作品、一度も試していない作品はキューに残す。
    // 実行中に足した作品にも触れない。
    const written = works.filter((work) => books[work.id]?.status === "published");
    const unfinished = works.filter((work) => books[work.id]?.status !== "published");
    const invalid = result.books.filter((book) => book.status === "invalid").length;
    const failed = result.books.length - written.length - invalid;
    const summary = [`成功 ${written.length}`, `失敗 ${failed}`, invalid ? `検査で不合格 ${invalid}` : "", result.canceled ? `未着手 ${result.skippedIds.length}` : ""].filter(Boolean).join(" · ");
    if (unfinished.length) retryWorks.set(operation.id, unfinished);
    if (result.canceled) operation.cancel(summary);
    else if (unfinished.length) operation.fail(new Error(summary));
    else operation.complete(summary);

    const finishedAt = new Date().toISOString();
    if (written.length && native) writeLastExport({ at: finishedAt, count: written.length, outputDir: settings.outputDir });
    dequeue(written.map((work) => work.id));
    patchRun(operation.id, () => ({
      finishedAt,
      books,
      canceled: result.canceled,
      states: Object.fromEntries(result.books.map((book) => [book.workId, book.status])),
    }));
    const review = result.books.some((book) => book.issues.length > 0);
    notifications.show({
      color: result.canceled ? "yellow" : unfinished.length ? "red" : review ? "yellow" : "green",
      title: result.canceled ? "書き出しを中止しました" : unfinished.length ? "書き出せない作品がありました" : native ? "EPUBを書き出しました" : "書き出しの見本を表示しました",
      message: summary,
    });
  } catch (error) {
    operation.fail(error);
    // 命令ごと失敗したときは、どの本が出来たかを言えない。途中までの印を残さない。
    patchRun(operation.id, () => ({ finishedAt: new Date().toISOString(), error: errorMessage(error), states: {} }));
    notifications.show({ color: "red", title: "EPUBを書き出せません", message: errorMessage(error) });
  } finally {
    unlisten?.();
  }
}
