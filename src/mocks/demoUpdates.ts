import type { StartUpdateJobRequest, UpdateJobSnapshot, UpdateJobItemState, DeferredUpdateCandidate } from "@/services/updateJobApi";
import type { UpdateTarget, WatchGroup, WatchId } from "@/types/library";

const demoSnapshot: UpdateJobSnapshot = {
  jobId: "preview-20260802", status: "completed", scope: "all", mode: "check_only", totals: 43, processed: 43, checkTotal: 43, checkProcessed: 43, saveTotal: 0, saveProcessed: 0, candidateCount: 3, savedCount: 0, errorCount: 0, activeLabel: null,
  startedAt: "2026-08-02T02:58:30Z", updatedAt: "2026-08-02T03:00:00Z", finishedAt: "2026-08-02T03:00:00Z",
  logs: [
    { id: 1, logType: "info", message: "43件の更新対象を確認しました", createdAt: "2026-08-02T02:58:40Z" },
    { id: 2, logType: "success", message: "3件の新しい候補が見つかりました", createdAt: "2026-08-02T03:00:00Z" },
  ],
  candidates: [
    { id: 1, key: "pixiv:12001", source: "pixiv", sourceId: "12001", title: "星を編む人 第十三話", subtitle: "青葉しおり・2026-08-14T00:00:00+09:00", targetLabel: "星を編む人", targetType: "series", selected: true, status: "candidate", kind: "sequel" },
    { id: 2, key: "fanbox:10920", source: "fanbox", sourceId: "10920", title: "制作ノート #25", subtitle: "2026-08-12T00:00:00+09:00", targetLabel: "mizu atelier", targetType: "author", selected: true, status: "candidate", kind: "new" },
    { id: 3, key: "fanbox:10880", source: "fanbox", sourceId: "10880", title: "4月のまとめ（加筆）", subtitle: "手元は第1版", targetLabel: "mizu atelier", targetType: "author", selected: true, status: "candidate", kind: "revision" },
  ],
  nextCandidateCursor: null,
  previousLogCursor: null,
};

const targets: UpdateTarget[] = [
    { id: "demo-target-1", targetType: "author", source: "pixiv", sourceKey: "8001234", displayName: "青葉しおり", enabled: true, lastCheckedAt: "2026-08-02T03:00:00Z", lastSeenSourceId: "12002", lastSeenSourceUpdatedAt: null, metadataJson: null, createdAt: "2026-08-02T03:00:00Z", updatedAt: "2026-08-02T03:00:00Z", watchGroups: ["毎日見る"] },
    { id: "demo-target-2", targetType: "series", source: "pixiv", sourceKey: "778120", displayName: "星を編む人", enabled: true, lastCheckedAt: "2026-08-02T03:00:00Z", lastSeenSourceId: "12001", lastSeenSourceUpdatedAt: null, metadataJson: null, createdAt: "2026-08-02T03:00:00Z", updatedAt: "2026-08-02T03:00:00Z", watchGroups: ["毎日見る"] },
    { id: "demo-target-3", targetType: "author", source: "fanbox", sourceKey: "mizu-atelier", displayName: "mizu atelier", enabled: false, lastCheckedAt: "2026-08-01T03:00:00Z", lastSeenSourceId: null, lastSeenSourceUpdatedAt: null, metadataJson: null, createdAt: "2026-08-02T03:00:00Z", updatedAt: "2026-08-02T03:00:00Z" },
  ];
const groups: WatchGroup[] = [
    { id: "demo-group-1", name: "毎日見る", sortOrder: 0, createdAt: "2026-08-02T03:00:00Z", updatedAt: "2026-08-02T03:00:00Z", targetIds: ["demo-target-1", "demo-target-2"] },
  ];

let nextJob = 1;
const jobs = new Map([[demoSnapshot.jobId, demoSnapshot]]);
const dismissed = new Set<string>();

export function demoUpdateJob(jobId: string | undefined): UpdateJobSnapshot {
  const job = jobId && jobs.get(jobId);
  if (!job) throw new Error("更新確認の履歴が見つかりません");
  return structuredClone(job);
}

export function demoUpdateJobs() {
  return [...jobs.values()].reverse().map(({ logs: _logs, candidates: _candidates, nextCandidateCursor: _next, previousLogCursor: _previous, ...job }) => job);
}

export function startDemoUpdateJob(request: StartUpdateJobRequest) {
  const now = new Date().toISOString();
  const snapshot: UpdateJobSnapshot = {
    ...structuredClone(demoSnapshot),
    jobId: `preview-${nextJob++}`,
    scope: request.scope,
    mode: request.mode,
    newWorksOnly: request.newWorksOnly ?? false,
    startedAt: now, updatedAt: now, finishedAt: now,
  };
  snapshot.candidates = snapshot.candidates.filter((item) => !dismissed.has(item.key)
    && (!request.newWorksOnly || item.kind !== "revision"));
  snapshot.candidateCount = snapshot.candidates.length;
  if (request.mode === "auto_save") {
    snapshot.candidates = snapshot.candidates.map((item) => ({ ...item, status: "saved" }));
    snapshot.savedCount = snapshot.candidateCount;
    snapshot.saveTotal = snapshot.candidateCount;
    snapshot.saveProcessed = snapshot.candidateCount;
  }
  snapshot.logs = [
    { id: 1, logType: "info", message: `${snapshot.checkProcessed}件の更新対象を確認しました`, createdAt: now },
    { id: 2, logType: "success", message: `${snapshot.candidateCount}件の新しい候補が見つかりました`, createdAt: now },
  ];
  jobs.set(snapshot.jobId, snapshot);
  return structuredClone(snapshot);
}

export function demoUpdateItems(jobId: string | undefined): UpdateJobItemState[] {
  return demoUpdateJob(jobId).candidates.map((item) => ({
    source: item.source, sourceId: item.sourceId, title: item.title,
    workId: item.workId, status: item.status, error: item.error ?? null,
  }));
}

export function saveDemoUpdateCandidates(jobId: string | undefined, ids: number[]) {
  const job = demoUpdateJob(jobId);
  job.candidates = job.candidates.map((item) => ids.includes(item.id) ? { ...item, status: "saved" } : item);
  job.savedCount = job.candidates.filter((item) => item.status === "saved").length;
  job.updatedAt = new Date().toISOString();
  job.finishedAt = job.updatedAt;
  jobs.set(job.jobId, job);
  return structuredClone(job);
}

export function clearDemoUpdateHistory(jobId: string | undefined = undefined): number {
  if (jobId !== undefined) return Number(jobs.delete(jobId));
  const count = jobs.size;
  jobs.clear();
  return count;
}

export function demoDismissedCount() { return dismissed.size; }

export function dismissDemoCandidate(key: string, hide: boolean) {
  if (hide) dismissed.add(key);
  else dismissed.delete(key);
}

export function restoreDemoCandidates(): number {
  const count = dismissed.size;
  dismissed.clear();
  return count;
}

export function demoDeferredCandidates(): DeferredUpdateCandidate[] {
  return demoSnapshot.candidates.filter((item) => dismissed.has(item.key)).map((item) => ({
    source: item.source, sourceId: item.sourceId, title: item.title,
    status: "dismissed", payloadJson: "{}",
  }));
}

export function demoWatchTargets(targetType: unknown, enabledOnly: boolean) {
  return structuredClone(targets.filter((item) => (!targetType || item.targetType === targetType) && (!enabledOnly || item.enabled))
    .map((item) => ({ ...item, watchGroups: groups.filter((group) => group.targetIds.includes(item.id)).map((group) => group.name) })));
}

export function demoWatchTarget(targetType: unknown, source: unknown, sourceKey: unknown) {
  return demoWatchTargets(targetType, false).find((item) => item.source === source && item.sourceKey === sourceKey);
}

export function addDemoWatchTarget(target: Pick<UpdateTarget, "targetType" | "source" | "sourceKey" | "displayName" | "enabled">) {
  const sourceKey = target.sourceKey.trim();
  if (!sourceKey || !target.displayName.trim()) throw new Error("監視対象の名前と ID を入力してください");
  const existing = targets.find((item) => item.targetType === target.targetType && item.source === target.source && item.sourceKey === sourceKey);
  const now = new Date().toISOString();
  if (existing) Object.assign(existing, target, { sourceKey, updatedAt: now });
  else targets.push({
    ...target, sourceKey, id: crypto.randomUUID(), createdAt: now, updatedAt: now,
    lastCheckedAt: null, lastSeenSourceId: null, lastSeenSourceUpdatedAt: null, metadataJson: null,
  });
}

export function changeDemoWatchTarget(id: unknown, enabled: boolean | null) {
  const index = targets.findIndex((item) => item.id === id);
  if (index < 0) return;
  if (enabled !== null) targets[index].enabled = enabled;
  else {
    targets.splice(index, 1);
    for (const group of groups) group.targetIds = group.targetIds.filter((value) => value !== id);
  }
}

export function demoWatchGroups() { return structuredClone(groups); }

export function changeDemoWatchGroup(id: unknown, name: string | null): WatchId | undefined {
  const index = groups.findIndex((item) => item.id === id);
  if (name === null) {
    if (index >= 0) groups.splice(index, 1);
  } else {
    const label = name.trim();
    if (!label || groups.some((item, i) => i !== index && item.name === label)) throw new Error("使えるグループ名を入力してください");
    const now = new Date().toISOString();
    if (index >= 0) Object.assign(groups[index], { name: label, updatedAt: now });
    else {
      const groupId = crypto.randomUUID();
      groups.push({ id: groupId, name: label, sortOrder: groups.length, createdAt: now, updatedAt: now, targetIds: [] });
      return groupId;
    }
  }
}

export function changeDemoWatchMembers(id: unknown, targetIds: WatchId[], add: boolean) {
  const group = groups.find((item) => item.id === id);
  if (!group) return 0;
  const before = group.targetIds.length;
  group.targetIds = add
    ? [...new Set([...group.targetIds, ...targetIds.filter((value) => targets.some((item) => item.id === value))])]
    : group.targetIds.filter((value) => !targetIds.includes(value));
  return Math.abs(group.targetIds.length - before);
}
