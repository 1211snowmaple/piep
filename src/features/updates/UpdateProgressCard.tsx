import type { ReactNode } from "react";
import { Box, Button, Card, Group, Progress, Text, Title } from "@mantine/core";
import { DangerButton } from "@/components/DangerButton";
import { reportJobAction } from "@/features/jobs/operationJobs";
import { updateActivity } from "@/features/jobs/activityRows";
import { formatNumber } from "@/lib/format";
import { isUpdateJobActive, type UpdateJobSnapshot, type UpdateJobSummary, type useUpdateJobs } from "./updateJobs";

/** 確認の状態を一文で。 */
export function updateStatusTitle(status: string, newWorksOnly = false): string {
  return ({
    queued: "開始を待っています",
    running: newWorksOnly ? "新作を確認しています" : "新作・改稿を確認しています",
    paused: "一時停止しています",
    auth_required: "接続し直す必要があります",
    canceling: "中止しています",
    canceled: "確認を中止しました",
    completed: newWorksOnly ? "新作の確認が終わりました" : "新作・改稿の確認が終わりました",
    failed: "確認できなかった対象があります",
  } as Record<string, string>)[status] ?? status;
}

/**
 * いま扱っている作品の題名。
 *
 * 動かさずに折り返す。題名は約 2.5 秒で入れ替わるので、流して見せても後ろまで
 * 読む前に先頭へ戻ってしまう。動いているあいだは2行ぶんの高さを取り、題名の
 * 長さで下の進み具合が上下しないようにする。
 */
export function JobActivityTitle({ label, reserveLines }: { label: string; reserveLines: boolean }) {
  return <Title order={2} size="h4" className={`update-job-title line-clamp-2${reserveLines ? " update-job-title--reserved" : ""}`} title={label}>{label}</Title>;
}

function StageProgress({ label, processed, total, animated }: { label: string; processed: number; total: number; animated: boolean }) {
  const value = total > 0 ? Math.min(100, processed / total * 100) : 0;
  return (
    <Box mt="sm">
      <Group justify="space-between" gap="sm" mb={5}>
        <Text size="sm" fw={600}>{label}</Text>
        <Text size="sm" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>{formatNumber(processed)} / {formatNumber(total)}件</Text>
      </Group>
      <Progress value={value} animated={animated} size="sm" aria-label={`${label} ${Math.round(value)}%`} />
    </Box>
  );
}

/** 進んでいる確認。終わった回は題の下の一行と、履歴の詳細で読む。 */
export function UpdateProgressCard({ job, summary, updateJobs, details }: {
  job: UpdateJobSnapshot;
  summary?: UpdateJobSummary;
  updateJobs: Pick<ReturnType<typeof useUpdateJobs>, "pause" | "resume" | "cancel">;
  /** この回の詳細を開くボタン。 */
  details: ReactNode;
}) {
  const running = isUpdateJobActive(job.status);
  // 一時停止と再接続待ちは、どちらも「止まっていて、押せば続きから動く」。
  // 再接続が要るほうにだけボタンが無いと、連携し直しても戻る道が無くなる。
  const stalled = !running;
  const save = job.scope === "save";
  const checkTotal = job.checkTotal ?? (save ? 0 : job.totals);
  const checkProcessed = job.checkProcessed ?? (save ? 0 : job.processed);
  const saveTotal = job.saveTotal ?? (save ? job.totals : 0);
  const saveProcessed = job.saveProcessed ?? (save ? job.processed : 0);
  const finishingProfiles = Boolean(running && job.activeLabel?.startsWith("作者・シリーズ情報を確認しています"));
  const profileProgress = job.activeLabel?.match(/（(\d+)\/(\d+)件完了）/);
  const view = updateActivity(summary ?? job);
  const status = updateStatusTitle(job.status, job.newWorksOnly);
  const counts = [`候補 ${formatNumber(job.candidateCount)}`, `保存 ${formatNumber(job.savedCount)}`, `エラー ${formatNumber(job.errorCount)}`, `保留 ${formatNumber(job.heldCount ?? 0)}`];
  if ((job.knownHeldCount ?? 0) > 0) counts.push(`前回から変わらない保留 ${formatNumber(job.knownHeldCount)}`);
  return (
    <Card p="md" className="update-progress-card" mt="md">
      <div className="update-progress-card__head">
        <Text size="sm" c="dimmed">{[view.title, view.subject].filter(Boolean).join("・")}</Text>
        <Group gap="xs" wrap="nowrap">
          {details}
          {job.status === "paused" && job.skippableItem && <Button size="xs" variant="default" title={job.skippableItem.title} onClick={() => reportJobAction(updateJobs.resume(job.jobId, false, job.skippableItem!.id), "対象をスキップできません")}>この対象をスキップ</Button>}
          {stalled && job.errorCount > 0 && <Button size="xs" variant="default" onClick={() => reportJobAction(updateJobs.resume(job.jobId, true), "再試行できません")}>失敗分を再試行</Button>}
          {running && <Button size="xs" variant="default" onClick={() => reportJobAction(updateJobs.pause(job.jobId), "一時停止できません")}>一時停止</Button>}
          {stalled && <Button size="xs" onClick={() => reportJobAction(updateJobs.resume(job.jobId), "再開できません")}>再開</Button>}
          <DangerButton size="xs" onClick={() => reportJobAction(updateJobs.cancel(job.jobId), "中止できません")}>中止</DangerButton>
        </Group>
      </div>
      {/* 止まっている間の状態は題の下の一行が言う。同じ文を二度は出さない。 */}
      {(running || job.activeLabel) && <JobActivityTitle label={job.activeLabel || status} reserveLines={running} />}
      <Text size="sm" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>{counts.join("・")}</Text>
      {checkTotal > 0 && <StageProgress label="確認" processed={checkProcessed} total={checkTotal} animated={running && checkProcessed < checkTotal} />}
      {(saveTotal > 0 || job.mode === "auto_save" || save) && <StageProgress label="見つけた作品の保存" processed={saveProcessed} total={saveTotal} animated={running && saveProcessed < saveTotal} />}
      {finishingProfiles && profileProgress && <StageProgress label="作者・シリーズ情報の更新" processed={Number(profileProgress[1])} total={Number(profileProgress[2])} animated={running} />}
      {finishingProfiles && <Text size="xs" c="dimmed" mt="sm">作者・シリーズ情報の更新が終わると、確認も終わります。</Text>}
    </Card>
  );
}
