import type { LucideIcon } from "@/lib/icons";
import { Icons } from "@/lib/icons";
import { formatNumber } from "@/lib/format";
import type { UpdateJobSummary } from "@/services/updateJobApi";
import { isUpdateJobTerminal, updateJobStatusMeta } from "@/features/updates/updateJobs";
import { updateJobScopeLabel } from "@/features/updates/updateJobOutcome";
import type { OperationJob, OperationKind, OperationStatus } from "./operationJobs";

export type ActivityTone = "active" | "ok" | "warn" | "bad" | "quiet";

/** 処理状況の一行。端末の操作と、ライブラリの保存・確認のジョブを同じ形で見せる。 */
export interface ActivityView {
  key: string;
  title: string;
  /** 題の後に薄く添える対象。 */
  subject: string | null;
  icon: LucideIcon;
  state: string;
  tone: ActivityTone;
  facts: string[];
  active: boolean;
  failed: boolean;
  /** 0〜100。割合が分からない処理は `null`。 */
  progress: number | null;
  updatedAt: string;
}

const KIND: Record<OperationKind, { icon: LucideIcon; running: string }> = {
  save: { icon: Icons.collect, running: "保存中" },
  update: { icon: Icons.watch, running: "確認中" },
  epub: { icon: Icons.epub, running: "書き出し中" },
  backup: { icon: Icons.database, running: "作成中" },
  restore: { icon: Icons.restore, running: "取り込み中" },
  search: { icon: Icons.search, running: "更新中" },
  maintenance: { icon: Icons.database, running: "実行中" },
};

const LOCAL_STATE: Record<Exclude<OperationStatus, "running" | "completed">, { label: string; tone: ActivityTone }> = {
  queued: { label: "待機中", tone: "quiet" },
  canceling: { label: "中止しています", tone: "quiet" },
  canceled: { label: "中止", tone: "quiet" },
  failed: { label: "失敗", tone: "bad" },
  paused: { label: "中断", tone: "warn" },
  interrupted: { label: "結果不明", tone: "warn" },
};

const LOCAL_ACTIVE = new Set<OperationStatus>(["queued", "running", "canceling"]);
/** 始めた時に必ず付く記録。何が進んでいるかを言わないので、行には出さない。 */
const STARTED = "処理を開始しました";

function share(done: number, total: number | null): number | null {
  return total ? Math.min(100, (done / total) * 100) : null;
}

function countOf(done: number, total: number): string {
  return `${formatNumber(done)} / ${formatNumber(total)}`;
}

export function localActivity(job: OperationJob): ActivityView {
  const kind = KIND[job.kind];
  const active = LOCAL_ACTIVE.has(job.status);
  const state = job.status === "running" ? { label: kind.running, tone: "active" as const }
    : job.status === "completed" ? { label: "完了", tone: "ok" as const }
      : LOCAL_STATE[job.status];
  const last = job.logs[job.logs.length - 1]?.message;
  const facts: string[] = [];
  if (job.total !== null && job.status !== "completed") facts.push(countOf(job.current, job.total));
  // 失敗の理由と、いま何をしているかは、記録を開かなくても読めるようにする。
  const reason = job.status === "failed"
    ? [...job.logs].reverse().find((log) => log.level === "error")?.message
    : last;
  if (reason && reason !== STARTED) facts.push(reason);
  if (job.detail && job.detail !== reason) facts.push(job.detail);
  return {
    key: `local-${job.id}`,
    title: job.label,
    subject: null,
    icon: kind.icon,
    state: state.label,
    tone: state.tone,
    facts,
    active,
    failed: job.status === "failed" || job.status === "interrupted",
    progress: active ? share(job.current, job.total) : null,
    updatedAt: job.updatedAt,
  };
}

const UPDATE_TONE: Record<UpdateJobSummary["status"], ActivityTone> = {
  queued: "quiet",
  running: "active",
  paused: "warn",
  auth_required: "warn",
  canceling: "quiet",
  canceled: "quiet",
  completed: "ok",
  failed: "bad",
};

export function updateActivity(job: UpdateJobSummary): ActivityView {
  const save = job.mode === "save";
  const active = !isUpdateJobTerminal(job.status);
  const meta = updateJobStatusMeta(job);
  const counts = ([
    ["候補", save ? 0 : job.candidateCount],
    ["保存", job.savedCount],
    ["エラー", job.errorCount],
    ["保留", job.heldCount ?? 0],
    ["前回から変わらない保留", job.knownHeldCount ?? 0],
  ] as const).filter(([, count]) => count > 0).map(([label, count]) => `${label}${formatNumber(count)}`);
  const facts = [countOf(job.processed, job.totals), ...counts];
  if (job.status === "completed" && !save && !counts.length) facts.push("新しい作品なし");
  if (job.activeLabel && job.status !== "completed") facts.push(job.activeLabel);
  return {
    key: `update-${job.jobId}`,
    title: save ? `${formatNumber(job.totals)}作品の保存`
      : job.newWorksOnly ? "新作の確認"
        : job.scope === "work" ? "改稿の確認" : "新作・改稿の確認",
    subject: save ? null
      : [job.subjectLabel, updateJobScopeLabel(job.scope), job.mode === "auto_save" ? "自動保存" : null]
        .filter(Boolean).join("・"),
    icon: save ? Icons.collect : Icons.watch,
    state: job.status === "running" ? (save ? "保存中" : "確認中") : meta.label,
    tone: meta.label === "完了（保留あり）" || meta.label === "一部失敗" ? "warn" : UPDATE_TONE[job.status],
    facts,
    active,
    failed: job.status === "failed",
    progress: active ? share(job.processed, job.totals) : null,
    updatedAt: job.updatedAt,
  };
}

/** 終わった処理を日ごとに分ける。並びは渡された順のまま。 */
export function groupByDay<T extends { updatedAt: string }>(rows: T[], now = new Date()): { label: string; rows: T[] }[] {
  const start = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const today = start(now);
  const groups: { label: string; rows: T[] }[] = [];
  for (const row of rows) {
    const at = new Date(row.updatedAt);
    const days = Number.isNaN(at.getTime()) ? null : Math.round((today - start(at)) / 86_400_000);
    const label = days === null ? "日時不明" : days === 0 ? "今日" : days === 1 ? "昨日" : at.toLocaleDateString("ja-JP");
    const last = groups[groups.length - 1];
    if (last?.label === label) last.rows.push(row);
    else groups.push({ label, rows: [row] });
  }
  return groups;
}
