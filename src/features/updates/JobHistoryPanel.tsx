import { ActionIcon, Button, Tooltip } from "@mantine/core";
import { DangerButton } from "@/components/DangerButton";
import { ActivityRow } from "@/features/jobs/ActivityRow";
import { groupByDay, updateActivity } from "@/features/jobs/activityRows";
import { formatDate, formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { isUpdateJobTerminal, type UpdateJobSummary } from "./updateJobs";

/**
 * 確認と保存の履歴。行の作りは処理状況と同じ。
 *
 * 残すためのものだが、消せないままでは溜まる一方になる。走っているものには
 * 消す口を出さない - 消せば、進んでいるものの行き先が画面から無くなる。
 */
export function JobHistoryPanel({ jobs, clearingAll, clearingJobId, onSelect, onClear, onClearFinished }: {
  jobs: UpdateJobSummary[];
  clearingAll: boolean;
  clearingJobId: string | null;
  onSelect: (jobId: string) => void;
  onClear: (jobId: string) => void;
  onClearFinished: () => void;
}) {
  const finished = jobs.filter((job) => isUpdateJobTerminal(job.status)).length;
  const row = ({ job }: { job: UpdateJobSummary }) => {
    const view = updateActivity(job);
    const at = formatDate(job.startedAt, true);
    return (
      <ActivityRow
        key={job.jobId}
        view={view}
        actions={<Button size="xs" variant="default" aria-label={`${at}の${view.title}の詳細`} onClick={() => onSelect(job.jobId)}>詳細</Button>}
        trailing={isUpdateJobTerminal(job.status) && (
          <Tooltip label="この履歴を削除">
            <ActionIcon variant="subtle" color="gray" size={32} aria-label={`${at}の履歴を削除`} loading={clearingJobId === job.jobId} onClick={() => onClear(job.jobId)}>
              <Icons.cancel size={IconSize.menu} />
            </ActionIcon>
          </Tooltip>
        )}
      />
    );
  };
  return (
    <div className="operations-results">
      {groupByDay(jobs.map((job) => ({ job, updatedAt: job.updatedAt }))).map((group, index) => (
        <section key={group.label}>
          <div className="activity-head">
            <h2>{group.label}</h2>
            {index === 0 && finished > 0 && <DangerButton size="xs" loading={clearingAll} onClick={onClearFinished}>終わった{formatNumber(finished)}件を削除</DangerButton>}
          </div>
          <ul className="activity-list">{group.rows.map(row)}</ul>
        </section>
      ))}
    </div>
  );
}
