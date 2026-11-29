import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { notifications } from "@mantine/notifications";
import { isTauriRuntime } from "@/services/dbApi";
import { getConnectionStatus } from "@/services/authApi";
import { getUpdateJobCommand, listUpdateJobsCommand, startIncompleteSaveRepairCommand, type UpdateJobSnapshot } from "@/services/updateJobApi";
import { invalidateAfterUpdateJob, isUpdateJobActive } from "./updateJobs";

// 補完は短い保存ジョブに分け、先に利用者のジョブが終わるのを待つ。
export const REPAIR_BATCH_SIZE = 50;
type RepairResult = { waiting: boolean; job?: UpdateJobSnapshot };
let starting: Promise<RepairResult> | null = null;

async function startRepair(shouldContinue: () => boolean): Promise<RepairResult> {
  const hasJobBlockingRepair = (await listUpdateJobsCommand()).some(({ status }) =>
    isUpdateJobActive(status) || status === "auth_required",
  );
  if (hasJobBlockingRepair) return { waiting: true };
  // 補完は web のセッションまで揃った pixiv の接続でだけ走らせる。
  if (!(await getConnectionStatus()).pixiv?.webSession) return { waiting: true };
  if (!shouldContinue()) return { waiting: false };
  const job = await startIncompleteSaveRepairCommand(REPAIR_BATCH_SIZE);
  return job ? { waiting: false, job } : { waiting: false };
}

/** 一部保存の作品を、同じ版・同じ欠けでは棚の上限まで取り直す。 */
export function startIncompleteSaveRepair(shouldContinue: () => boolean = () => true): Promise<RepairResult> {
  starting ??= startRepair(shouldContinue).finally(() => { starting = null; });
  return starting;
}

export function useIncompleteSaveRepair() {
  const client = useQueryClient();
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let running = false;
    let finished = false;
    let jobId: string | undefined;
    let announced = false;
    let timer: number;
    const tick = async () => {
      if (disposed || running || finished) return;
      running = true;
      try {
        if (jobId) {
          // 残りの補完は、間を空けて次の確認で始める。
          const job = await getUpdateJobCommand(jobId);
          if (!isUpdateJobActive(job.status)) { invalidateAfterUpdateJob(client); jobId = undefined; }
          return;
        }
        const result = await startIncompleteSaveRepair(() => !disposed);
        if (result.job) {
          jobId = result.job.jobId;
          if (!announced) notifications.show({ color: "blue", title: "保存済み作品を補完しています", message: "不足していた挿絵や作品情報を少しずつ再確認します。進捗は操作履歴で確認できます。" });
          announced = true;
        } else if (!result.waiting) finished = true;
      } catch (error) { console.error("保存済み作品の補完を開始できませんでした", error); }
      finally {
        running = false;
        if (!disposed && !finished) timer = window.setTimeout(() => void tick(), jobId ? 2_000 : 60_000);
      }
    };
    timer = window.setTimeout(() => void tick(), 5_000);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [client]);
}
