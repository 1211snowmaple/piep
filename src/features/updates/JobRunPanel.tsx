import { useState } from "react";
import { Button, Text, Title } from "@mantine/core";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { ActivityLog } from "@/features/jobs/ActivityRow";
import { updateActivity } from "@/features/jobs/activityRows";
import { acquisitionStatusMeta } from "@/lib/acquisition";
import { formatDate, formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import type { UpdateJobItemState } from "@/services/updateJobApi";
import { isUpdateJobTerminal, type UpdateJobSnapshot, type UpdateJobSummary } from "./updateJobs";
import { heldAcquisitionKind, heldReason, summarizeUpdateJobItems } from "./updateJobOutcome";
import { UpdateWorkRow } from "./UpdateWorkRow";

const HELD_PAGE_SIZE = 50;

/** 一回の確認・保存の中身。結果・保留になった作品・記録を続けて読めるようにする。 */
export function JobRunPanel({ job, summary, items, loading, error, onRetry, onBack, onShowDeferred, onOlderLogs }: {
  job: UpdateJobSnapshot;
  /** 一覧の側が持つ対象の名前を使う。 */
  summary?: UpdateJobSummary;
  items: UpdateJobItemState[] | null;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  onBack: () => void;
  onShowDeferred: () => void;
  onOlderLogs: () => void;
}) {
  const view = updateActivity(summary ?? job);
  return (
    <div className="update-run">
      <div className="update-run__head">
        <Button variant="default" size="xs" leftSection={<Icons.back size={IconSize.menu} />} onClick={onBack}>履歴の一覧</Button>
        <div>
          <Title order={2} size="h4">{view.title}</Title>
          <Text size="sm" c="dimmed">{[view.subject, `${formatDate(job.startedAt, true)}に開始`].filter(Boolean).join("・")}</Text>
        </div>
      </div>
      <JobResults job={job} items={items} loading={loading} error={error} onRetry={onRetry} onShowDeferred={onShowDeferred} />
      <section>
        <h3>記録</h3>
        <div className="update-run__box">
          <ActivityLog
            logs={job.logs.map((log) => ({ id: log.id, level: log.logType, message: log.message, createdAt: log.createdAt }))}
            onOlder={job.previousLogCursor ? onOlderLogs : undefined}
          />
        </div>
      </section>
    </div>
  );
}

/** 選んだジョブの結果。履歴にだけ残る保留もここで表示する。 */
export function JobResults({ job, items, loading, error, onRetry, onShowDeferred }: {
  job: UpdateJobSnapshot;
  items: UpdateJobItemState[] | null;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  onShowDeferred: () => void;
}) {
  const [visibleHeldCount, setVisibleHeldCount] = useState(HELD_PAGE_SIZE);
  const terminal = isUpdateJobTerminal(job.status);
  if (terminal && loading) return <LoadingState label="結果を読み込んでいます" />;
  if (terminal && error) return <ErrorState error={error} retry={onRetry} />;
  if (terminal && !items) return <EmptyState icon={Icons.confirm} title="結果の内訳はデスクトップアプリで確認できます" description="候補と記録は、この画面で確認できます。" />;
  const result = summarizeUpdateJobItems(items ?? []);
  const facts: [string, string][] = [["処理した件数", `${formatNumber(job.processed)} / ${formatNumber(job.totals)}`]];
  const add = (label: string, count: number, note = "") => { if (count > 0) facts.push([label, `${formatNumber(count)}件${note}`]); };
  if (terminal && result.checkedTargets > 0) add("確認した作者・シリーズ", result.checkedTargets);
  add("候補", job.candidateCount);
  add("保存", job.savedCount);
  if (terminal) add("スキップ", job.mode === "save" ? result.skippedCandidates : 0);
  if (terminal) add("変更なし", job.mode === "save" ? 0 : result.unchanged);
  add("エラー", job.errorCount, result.skippedChecks > 0 ? `（うち${formatNumber(result.skippedChecks)}件は確認をスキップ）` : "");
  if (!terminal) add("保留", job.heldCount ?? 0);
  add("見つからない", result.missing.length);
  add("閲覧条件待ち", result.access.length);
  add("一部保存", result.partial.length);
  add("取得エラー", result.errors.length);
  add("そのほかの保留", result.other.length);
  add("前回から変わらない保留", job.knownHeldCount ?? 0);
  return (
    <>
      <section>
        <h3>{terminal ? "結果" : "ここまでの結果"}</h3>
        <dl className="update-run__box update-run__facts">
          {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      </section>
      <section>
        <h3>保留になった作品{result.held.length > 0 && <span>{formatNumber(result.held.length)}作品</span>}</h3>
        {!terminal && loading ? <LoadingState label="保留になった作品を読み込んでいます" />
          : !terminal && error ? <ErrorState error={error} retry={onRetry} />
            : result.held.length === 0 ? <Text size="sm" c="dimmed">この回で保留になった作品はありません。</Text> : <>
              {result.missing.length > 0 && <Text size="sm" c="dimmed" mb="xs">見つからない作品も、保存済みの内容は手元に残っています。</Text>}
              {result.access.length > 0 && (
                <div className="update-run__note">
                  <Text size="sm" c="dimmed">閲覧条件待ちの作品は、条件が変わった後に「保留」から再確認できます。</Text>
                  <Button size="xs" variant="default" onClick={onShowDeferred}>「保留」を開く</Button>
                </div>
              )}
              <div className="update-works-card"><ul className="update-works">
                {result.held.slice(0, visibleHeldCount).map((item, index) => (
                  <UpdateWorkRow
                    key={`${item.source}:${item.sourceId}:${index}`}
                    source={item.source}
                    sourceId={item.sourceId}
                    workId={item.workId}
                    title={item.title || item.sourceId || "作品"}
                    metadata={item.metadata}
                    status={acquisitionStatusMeta(heldAcquisitionKind(heldReason(item)))}
                    detail={item.error || "確認を保留しました。保存済みの内容は残っています。"}
                  />
                ))}
              </ul></div>
              {result.held.length > visibleHeldCount && <div className="updates-panel-foot"><Button variant="default" onClick={() => setVisibleHeldCount((count) => count + HELD_PAGE_SIZE)}>さらに表示（残り{formatNumber(result.held.length - visibleHeldCount)}作品）</Button></div>}
            </>}
      </section>
    </>
  );
}
