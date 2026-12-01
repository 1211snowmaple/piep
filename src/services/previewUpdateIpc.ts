import type { StartUpdateJobRequest, UpdateJobSnapshot } from "./updateJobApi";
import { emitInPreview } from "./previewEvents";
import type { UpdateTarget } from "@/types/library";
import {
  addDemoWatchTarget, changeDemoWatchGroup, changeDemoWatchMembers, changeDemoWatchTarget,
  clearDemoUpdateHistory, demoDeferredCandidates, demoDismissedCount, demoUpdateItems, demoUpdateJob,
  demoUpdateJobs, demoWatchGroups, demoWatchTarget, demoWatchTargets, dismissDemoCandidate,
  restoreDemoCandidates, saveDemoUpdateCandidates, startDemoUpdateJob,
} from "@/mocks/demoUpdates";

type Args = Record<string, unknown>;
const stringArg = (value: unknown) => typeof value === "string" ? value : undefined;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const numbers = (value: unknown): number[] => Array.isArray(value) ? value.filter((item): item is number => typeof item === "number") : [];

function publish(snapshot: UpdateJobSnapshot) {
  emitInPreview("update-job-progress", snapshot);
  return snapshot;
}

export const previewUpdateCommands = new Map<string, (args: Args) => unknown>([
  ["list_update_jobs", demoUpdateJobs],
  ["get_update_job", ({ jobId }) => demoUpdateJob(stringArg(jobId))],
  ["start_update_job", ({ request }) => publish(startDemoUpdateJob(request as StartUpdateJobRequest))],
  ["list_update_job_item_states", ({ jobId }) => demoUpdateItems(stringArg(jobId))],
  ["list_update_job_held_item_states", ({ jobId }) => demoUpdateItems(stringArg(jobId)).filter((item) => item.status === "held")],
  ["clear_finished_update_jobs", () => clearDemoUpdateHistory()],
  ["clear_update_job", ({ jobId }) => { if (typeof jobId === "string") clearDemoUpdateHistory(jobId); }],
  ["save_update_job_candidates", ({ jobId, candidateIds }) => publish(saveDemoUpdateCandidates(stringArg(jobId), numbers(candidateIds)))],
  ["count_dismissed_update_candidates", demoDismissedCount],
  ["restore_dismissed_update_candidates", restoreDemoCandidates],
  ["dismiss_update_candidate", ({ source, sourceId, dismissed }) => {
    if (typeof source === "string" && typeof sourceId === "string") dismissDemoCandidate(`${source}:${sourceId}`, dismissed === true);
  }],
  ["list_deferred_update_candidates", demoDeferredCandidates],
  ["recheck_deferred_update_candidates", ({ keys }) => {
    for (const key of strings(keys)) dismissDemoCandidate(key, false);
    return publish(startDemoUpdateJob({ scope: "targets", mode: "check_only" }));
  }],
  ["count_saved_deferred_update_candidates", () => 0],
  ["list_update_targets", ({ targetType, enabledOnly }) => demoWatchTargets(targetType, enabledOnly === true)],
  ["get_update_target", ({ targetType, source, sourceKey }) => demoWatchTarget(targetType, source, sourceKey) ?? null],
  ["upsert_update_target", ({ target }) => addDemoWatchTarget(target as UpdateTarget)],
  ["set_update_target_enabled", ({ targetId, enabled }) => changeDemoWatchTarget(targetId, enabled === true)],
  ["delete_update_target", ({ targetId }) => changeDemoWatchTarget(targetId, null)],
  ["list_watch_groups", demoWatchGroups],
  ["create_watch_group", ({ name }) => changeDemoWatchGroup(undefined, stringArg(name) ?? "")],
  ["rename_watch_group", ({ groupId, name }) => { changeDemoWatchGroup(groupId, stringArg(name) ?? ""); }],
  ["delete_watch_group", ({ groupId }) => { changeDemoWatchGroup(groupId, null); }],
  ["set_watch_group_members", ({ groupId, targetIds, add }) => changeDemoWatchMembers(groupId, strings(targetIds), add === true)],
]);
