import { describe, expect, it } from "vitest";
import type { UpdateJobSummary } from "@/services/updateJobApi";
import { groupByDay, localActivity, updateActivity } from "./activityRows";
import type { OperationJob } from "./operationJobs";

const update: UpdateJobSummary = {
  jobId: "check", status: "completed", scope: "all", mode: "check_only", totals: 43, processed: 43,
  candidateCount: 0, savedCount: 0, errorCount: 0, activeLabel: null,
  startedAt: "2026-08-02T03:00:00Z", updatedAt: "2026-08-02T03:01:00Z", finishedAt: "2026-08-02T03:01:00Z",
};
const local: OperationJob = {
  id: "backup", kind: "backup", label: "ライブラリのバックアップ", detail: "D:/控え", status: "failed", current: 0, total: null,
  startedAt: "2026-08-02T03:00:00Z", updatedAt: "2026-08-02T03:01:00Z", finishedAt: "2026-08-02T03:01:00Z", canCancel: false, canRetry: true,
  logs: [
    { id: "1", level: "info", message: "処理を開始しました", createdAt: "2026-08-02T03:00:00Z" },
    { id: "2", level: "error", message: "空き容量が足りません", createdAt: "2026-08-02T03:01:00Z" },
    { id: "3", level: "info", message: "新しい操作として再試行しました", createdAt: "2026-08-02T03:02:00Z" },
  ],
};

describe("処理状況の行", () => {
  it("失敗の理由を、再試行の後も行に出す", () => {
    const view = localActivity(local);
    expect(view).toMatchObject({ state: "失敗", tone: "bad", failed: true, active: false });
    expect(view.facts).toEqual(["空き容量が足りません", "D:/控え"]);
  });

  it("候補・エラー・保留は、数がある物だけを出す", () => {
    expect(updateActivity(update).facts).toEqual(["43 / 43", "新しい作品なし"]);
    expect(updateActivity({ ...update, candidateCount: 3, heldCount: 2, knownHeldCount: 5 }).facts)
      .toEqual(["43 / 43", "候補3", "保留2", "前回から変わらない保留5"]);
  });

  it("対象の名前と、見つけた作品を保存する回だと分かる", () => {
    expect(updateActivity({ ...update, scope: "author", subjectLabel: "青葉しおり", mode: "auto_save", newWorksOnly: true }))
      .toMatchObject({ title: "新作の確認", subject: "青葉しおり・作者・自動保存" });
  });

  it("接続待ちや一時停止は進行中として残し、理由を添える", () => {
    const view = updateActivity({ ...update, status: "auth_required", processed: 12, activeLabel: "FANBOXの接続が切れています" });
    expect(view).toMatchObject({ active: true, failed: false, tone: "warn", state: "再接続が必要" });
    expect(view.facts).toContain("FANBOXの接続が切れています");
  });

  it("終わった処理を今日・昨日・日付に分ける", () => {
    const now = new Date(2026, 7, 3, 9);
    const at = (day: number) => ({ updatedAt: new Date(2026, 7, day, 23, 59).toISOString() });
    expect(groupByDay([at(3), at(2), at(1), at(1), { updatedAt: "" }], now).map((group) => [group.label, group.rows.length]))
      .toEqual([["今日", 1], ["昨日", 1], ["2026年8月1日", 2], ["日時不明", 1]]);
  });
});
