import { useMemo, useState } from "react";
import { Button, Loader, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useAppNavigate } from "@/app/router";
import { Icons, IconSize } from "@/lib/icons";
import { errorMessage, formatNumber } from "@/lib/format";
import { PageHeader } from "@/components/PageHeader";
import { PageStatus } from "@/components/PageStatus";
import { RuntimeNotice } from "@/components/RuntimeNotice";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { MotionTabs as Tabs } from "@/components/MotionTabs";
import {
  isUpdateJobTerminal,
  preferredVisibleUpdateJob,
  useUpdateJobs,
  type UpdateJobSummary,
} from "@/features/updates/updateJobs";
import { clearFinishedUpdateJobsCommand } from "@/services/updateJobApi";
import { ActivityLog, ActivityRow } from "./ActivityRow";
import { groupByDay, localActivity, updateActivity, type ActivityView } from "./activityRows";
import { dedupeActivityOperations } from "./activityAggregation";
import {
  clearCompletedOperations,
  reportJobAction,
  requestOperationCancel,
  retryOperation,
  useOperationJobs,
  type OperationJob,
} from "./operationJobs";
import { useUpdateJobLogs } from "./useUpdateJobLogs";

type Filter = "all" | "active" | "failed";
type Activity = ActivityView & ({ type: "local"; job: OperationJob } | { type: "update"; job: UpdateJobSummary });

const EMPTY: Record<Filter, { title: string; description: string }> = {
  all: { title: "処理の記録はまだありません", description: "保存、確認、EPUBの書き出し、バックアップの進み具合と結果が並びます。" },
  active: { title: "進行中の処理はありません", description: "処理を始めると、進み具合がここに出ます。" },
  failed: { title: "失敗した処理はありません", description: "失敗した時は、理由と再試行のボタンがここに出ます。" },
};

export default function OperationsPage() {
  const navigate = useAppNavigate();
  const localJobs = useOperationJobs();
  const updateJobs = useUpdateJobs();
  const updateLogs = useUpdateJobLogs(updateJobs);
  const [filter, setFilter] = useState<Filter>("all");
  const [clearing, setClearing] = useState(false);
  const [openLocal, setOpenLocal] = useState<ReadonlySet<string>>(new Set());

  const activities = useMemo<Activity[]>(() => [
    ...updateJobs.jobs.map((job): Activity => ({ ...updateActivity(job), type: "update", job })),
    ...dedupeActivityOperations(localJobs, updateJobs.jobs).map((job): Activity => ({ ...localActivity(job), type: "local", job })),
  ].sort((a, b) => Number(b.active) - Number(a.active) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt)), [localJobs, updateJobs.jobs]);

  // 更新確認の記録はライブラリから読む。読めるまでは、足りない数を件数として出さない。
  const recordsUnknown = Boolean(updateJobs.loading || updateJobs.loadError) && !updateJobs.jobs.length;
  const active = activities.filter((activity) => activity.active);
  const failed = activities.filter((activity) => activity.failed);
  const counts: Record<Filter, number> = { all: activities.length, active: active.length, failed: failed.length };
  const shown = filter === "all" ? activities : filter === "active" ? active : failed;
  const groups = groupByDay(shown.filter((activity) => !activity.active));
  const newestCheck = preferredVisibleUpdateJob(updateJobs.jobs);

  // 画面側の記録と、ライブラリにある更新ジョブの両方を消す。片方だけだと
  // 「削除」を押しても更新の履歴が残り続ける。
  const clearHistory = async () => {
    setClearing(true);
    let deleted = false;
    try {
      await clearFinishedUpdateJobsCommand();
      clearCompletedOperations();
      deleted = true;
      await updateJobs.loadJobs();
    } catch (error) {
      notifications.show({ color: "red", title: deleted ? "処理の記録を読み直せません" : "履歴を削除できません", message: errorMessage(error) });
    } finally {
      setClearing(false);
    }
  };
  const confirmClearHistory = () => modals.openConfirmModal({
    title: "完了した履歴を削除しますか？",
    children: <Text size="sm">終わった処理の記録を、失敗した物も含めて削除します。保存した作品は削除されません。進行中の処理は残ります。</Text>,
    labels: { confirm: "履歴を削除", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => void clearHistory(),
  });
  const runUpdateJobAction = async (action: Promise<unknown>, failureTitle: string) => {
    try {
      await action;
    } catch (error) {
      notifications.show({ color: "red", title: failureTitle, message: errorMessage(error) });
      return;
    }
    try {
      await updateJobs.loadJobs();
    } catch (error) {
      notifications.show({ color: "red", title: "処理の記録を読み直せません", message: errorMessage(error) });
    }
  };

  const localRow = (activity: Activity & { type: "local" }) => {
    const { job } = activity;
    const open = openLocal.has(job.id);
    return (
      <ActivityRow
        key={activity.key}
        view={activity}
        open={open}
        onToggle={job.logs.length ? () => setOpenLocal((current) => {
          const next = new Set(current);
          if (!next.delete(job.id)) next.add(job.id);
          return next;
        }) : undefined}
        actions={<>
          {job.canRetry && <Button variant="default" size="xs" aria-label={`${job.label}を再試行`} onClick={() => reportJobAction(retryOperation(job.id), "再試行できません")}>再試行</Button>}
          {job.canCancel && <DangerButton size="xs" aria-label={`${job.label}を中止`} onClick={() => void requestOperationCancel(job.id)}>中止</DangerButton>}
        </>}
      >
        <ActivityLog logs={job.logs} />
      </ActivityRow>
    );
  };

  const updateRow = (activity: Activity & { type: "update" }) => {
    const { job, title } = activity;
    const button = (label: string, action: () => Promise<unknown>, failure: string) => (
      <Button variant="default" size="xs" aria-label={`${title}を${label}`} onClick={() => void runUpdateJobAction(action(), failure)}>{label}</Button>
    );
    return (
      <ActivityRow
        key={activity.key}
        view={activity}
        open={updateLogs.openJob === job.jobId}
        onToggle={() => updateLogs.toggle(job.jobId)}
        actions={<>
          {job.status === "auth_required" && <Button variant="default" size="xs" onClick={() => navigate("/settings")}>接続を確認</Button>}
          {job.status === "running" && button("一時停止", () => updateJobs.pause(job.jobId), "一時停止できません")}
          {(job.status === "paused" || job.status === "auth_required") && button("再開", () => updateJobs.resume(job.jobId), "再開できません")}
          {job.status === "failed" && button("再試行", () => updateJobs.resume(job.jobId, true), "再試行できません")}
          {/* 新作・改稿の画面が開くのは一番新しい回なので、古い回の行には出さない。 */}
          {job.mode !== "save" && job.candidateCount > 0 && job.jobId === newestCheck?.jobId && <Button variant="default" size="xs" onClick={() => navigate("/updates")}>候補を見る</Button>}
          {!isUpdateJobTerminal(job.status) && job.status !== "canceling" && <DangerButton size="xs" aria-label={`${title}を中止`} onClick={() => void runUpdateJobAction(updateJobs.cancel(job.jobId), "中止できません")}>中止</DangerButton>}
        </>}
      >
        <ActivityLog
          logs={updateLogs.logs(job.jobId).map((log) => ({ id: log.id, level: log.logType, message: log.message, createdAt: log.createdAt }))}
          loading={updateLogs.loading}
          onOlder={updateLogs.cursor(job.jobId) ? () => updateLogs.loadOlder(job.jobId) : undefined}
        />
      </ActivityRow>
    );
  };
  const row = (activity: Activity) => activity.type === "local" ? localRow(activity) : updateRow(activity);
  const running = shown.filter((activity) => activity.active);
  const count = (value: Filter) => recordsUnknown ? null : <span className="library-tab__count">{formatNumber(counts[value])}</span>;

  return (
    <div className="page page--contained operations-page">
      <PageHeader
        title="処理状況"
        actions={
          <DangerButton leftSection={<Icons.delete size={IconSize.menu} />} loading={clearing} disabled={!activities.some((activity) => !activity.active)} onClick={confirmClearHistory}>
            完了した履歴を削除
          </DangerButton>
        }
      />
      {recordsUnknown ? (
        <PageStatus
          tone={updateJobs.loadError ? "bad" : undefined}
          icon={updateJobs.loadError ? <Icons.error size={IconSize.action} /> : <Loader size={16} aria-hidden />}
          title={updateJobs.loadError ? "処理の記録を読み込めませんでした" : "処理の記録を読み込んでいます"}
        />
      ) : (
        <PageStatus
          icon={active.length ? <Loader size={16} aria-hidden /> : undefined}
          title={active.length ? `進行中 ${formatNumber(active.length)}件` : "進行中の処理はありません"}
          sub={failed.length ? `失敗 ${formatNumber(failed.length)}件` : undefined}
        />
      )}
      <RuntimeNotice />
      <Tabs className="operations-tabs" contentSelector=".operations-results" value={filter} onChange={(value) => setFilter((value as Filter | null) ?? "all")}>
        <Tabs.List aria-label="処理状況の絞り込み">
          <Tabs.Tab value="all"><span className="library-tab">すべて{count("all")}</span></Tabs.Tab>
          <Tabs.Tab value="active"><span className="library-tab">進行中{count("active")}</span></Tabs.Tab>
          <Tabs.Tab value="failed"><span className="library-tab">失敗{count("failed")}</span></Tabs.Tab>
        </Tabs.List>
      </Tabs>
      <div className="operations-results">
        {updateJobs.loadError ? <ErrorState error={updateJobs.loadError} retry={() => reportJobAction(updateJobs.loadJobs(), "処理の記録を読み直せません")} /> : null}
        {recordsUnknown && !updateJobs.loadError && <LoadingState label="処理の記録を読み込んでいます" />}
        {running.length > 0 && <section><h2>進行中</h2><ul className="activity-list">{running.map(row)}</ul></section>}
        {groups.map((group) => <section key={group.label}><h2>{group.label}</h2><ul className="activity-list">{group.rows.map(row)}</ul></section>)}
        {!shown.length && !recordsUnknown && !updateJobs.loadError && <EmptyState icon={Icons.pending} title={EMPTY[filter].title} description={EMPTY[filter].description} />}
      </div>
    </div>
  );
}
