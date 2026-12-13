import { notifications } from "@mantine/notifications";
import { errorMessage } from "@/lib/format";
import { isTauriRuntime } from "@/services/dbApi";
import { startUpdateJobCommand } from "@/services/updateJobApi";
import { loadSchedule } from "@/features/updates/updateSchedule";
import type { WorkId } from "@/types/library";

/**
 * 作品・作者・シリーズをその場で確認する。監視対象の登録には手を加えない。
 * 作者の保存済み作品の改稿を含めるかどうかは、更新の設定に従う。
 */
export async function startSingleCheck(
  target:
    | { kind: "work"; workId: WorkId; label: string }
    | { kind: "author" | "series"; source: string; sourceKey: string; label: string },
): Promise<void> {
  if (!isTauriRuntime()) {
    notifications.show({ color: "gray", message: "デスクトップアプリでのみ実行できます" });
    return;
  }
  const schedule = await loadSchedule();
  await startUpdateJobCommand({
    scope: target.kind === "work" ? "work" : (target.kind as "author" | "series"),
    mode: "check_only",
    workIds: target.kind === "work" ? [target.workId] : null,
    adhocTargets: target.kind === "work"
      ? null
      : [{ targetType: target.kind, source: target.source, sourceKey: target.sourceKey, displayName: target.label }],
    watchSaved: schedule.watchSaved,
  });
}

/** 確認の開始を試み、ボタンを押した利用者に開始または失敗を知らせる。 */
export async function runSingleCheck(
  target: Parameters<typeof startSingleCheck>[0],
  onStarted?: () => void,
): Promise<void> {
  try {
    await startSingleCheck(target);
    notifications.show({ color: "piep", title: "更新を確認しています", message: `「${target.label}」の結果は新作・改稿の画面に出ます` });
    onStarted?.();
  } catch (error) {
    notifications.show({ color: "red", title: "更新確認を開始できません", message: errorMessage(error) });
  }
}
