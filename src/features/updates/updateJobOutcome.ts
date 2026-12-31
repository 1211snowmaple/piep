import type { UpdateJobItemState, UpdateJobSummary } from "@/services/updateJobApi";

type HeldReason = "partial" | "missing" | "access" | "error" | "other";

export function heldReason(item: Pick<UpdateJobItemState, "error">): HeldReason {
  const reason = item.error ?? "";
  if (reason.includes("[一部保存]") || reason.includes("本文は保存しましたが")) return "partial";
  if (reason.includes("公開元で投稿が見つからない") || reason.includes("公開元で投稿が見つかりません") || reason.includes("[見つからない]")) return "missing";
  if (reason.includes("閲覧制限") || reason.includes("閲覧条件") || reason.includes("必要な支援額")) return "access";
  if (reason.startsWith("[通信エラー]") || reason.startsWith("[エラー]")) return "error";
  return "other";
}

export function heldAcquisitionKind(reason: HeldReason): string {
  return ({ partial: "incomplete", missing: "unavailable", access: "restricted", error: "error", other: "held" })[reason];
}

export function summarizeUpdateJobItems(items: UpdateJobItemState[]) {
  const held = items.filter((item) => item.status === "held");
  return {
    unchanged: items.filter((item) => item.itemType === "work" && item.status === "skipped").length,
    skippedChecks: items.filter((item) => item.status === "failed" && item.error?.startsWith("[確認をスキップ]")).length,
    skippedCandidates: items.filter((item) => item.itemType === "candidate" && item.status === "skipped").length,
    checkedTargets: items.filter((item) => item.itemType === "target" && item.status === "done").length,
    held,
    partial: held.filter((item) => heldReason(item) === "partial"),
    missing: held.filter((item) => heldReason(item) === "missing"),
    access: held.filter((item) => heldReason(item) === "access"),
    errors: held.filter((item) => heldReason(item) === "error"),
    other: held.filter((item) => heldReason(item) === "other"),
  };
}

/** 確認する範囲の、画面での呼び方。 */
export function updateJobScopeLabel(scope: string): string {
  return ({ all: "すべての監視対象", work: "作品", author: "作者", series: "シリーズ", targets: "監視グループ", save: "候補", favorite: "お気に入り", reading: "読みかけ" } as Record<string, string>)[scope] ?? scope;
}

export function updateJobSubject(job: UpdateJobSummary): string {
  const scope = updateJobScopeLabel(job.scope);
  const action = ({ check_only: "確認のみ", auto_save: "確認と自動保存", save: "保存" } as Record<string, string>)[job.mode] ?? job.mode;
  const mode = job.newWorksOnly ? `新作だけ · ${action}` : action;
  if (!job.subjectLabel) return `${scope} · ${mode}`;
  const provider = job.subjectSource === "fanbox" ? "FANBOX" : job.subjectSource === "pixiv" ? "pixiv" : job.subjectSource;
  return `${job.subjectLabel} · ${provider ? `${provider} · ` : ""}${scope} · ${mode}`;
}
