import type { UpdateJobSnapshot } from "./updateJobs";
import { acquisitionStatusMeta } from "@/lib/acquisition";
import { heldAcquisitionKind, heldReason } from "./updateJobOutcome";

type Candidate = UpdateJobSnapshot["candidates"][number];

export function isSavableCandidateStatus(status: string): boolean {
  return status === "candidate" || status === "failed";
}

/**
 * もう手を動かす余地のない候補か。
 *
 * 「保存する候補」は、これから決めるものの一覧である。済んだものを同じ顔で
 * 並べ続けると、44件保存し終えた次の日も44件が待っているように見え、どれが
 * 残りなのか読めなくなる。消しはしない - 数えて畳み、開けば出てくる。
 */
export function isSettledCandidateStatus(status: string): boolean {
  return status === "saved" || status === "skipped" || status === "done";
}

export function isSavableCandidate(candidate: Candidate, allowQueued = false) {
  return isSavableCandidateStatus(candidate.status) || (allowQueued && candidate.status === "queued");
}

function candidateStatusLabel(status: Candidate["status"]): string {
  return ({ candidate: "候補", queued: "待機中", running: "保存中", saved: "保存済み", failed: "失敗", held: "保留", skipped: "スキップ", done: "処理済み" } as Record<string, string>)[status] ?? status;
}

export function candidateStatusMeta(candidate: Candidate): { label: string; color: string } {
  if (candidate.status === "held" || candidate.status === "failed") {
    const kind = heldAcquisitionKind(heldReason({ error: candidate.error ?? null }));
    return acquisitionStatusMeta(kind === "held" && candidate.status === "failed" ? "error" : kind);
  }
  return { label: candidateStatusLabel(candidate.status), color: candidate.status === "saved" ? "green" : "gray" };
}
