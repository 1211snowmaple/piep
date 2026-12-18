import { notifications } from "@mantine/notifications";
import { errorMessage } from "@/lib/format";
import { getIpc } from "@/services/ipc";
import { startUpdateJobCommand } from "@/services/updateJobApi";
import { loadSchedule } from "@/features/updates/updateSchedule";
import type { WorkId } from "@/types/library";

type SingleCheckTarget =
  | { kind: "work"; workId: WorkId; label: string }
  | { kind: "author" | "series"; source: string; sourceKey: string; label: string };

/**
 * 監視の登録を変えず、作品・作者・シリーズを一度だけ確認する。
 * 作者の保存済み作品の改稿を含めるかどうかは、更新の設定に従う。
 */
export async function runSingleCheck(
  target: SingleCheckTarget,
  onStarted?: () => void,
): Promise<void> {
  if (getIpc().isPreview) {
    notifications.show({ color: "gray", message: "デスクトップアプリでのみ実行できます" });
    return;
  }
  try {
    const schedule = await loadSchedule();
    await startUpdateJobCommand({
      scope: target.kind,
      mode: "check_only",
      workIds: target.kind === "work" ? [target.workId] : null,
      adhocTargets: target.kind === "work"
        ? null
        : [{ targetType: target.kind, source: target.source, sourceKey: target.sourceKey, displayName: target.label }],
      watchSaved: schedule.watchSaved,
    });
    notifications.show({ color: "piep", title: "更新を確認しています", message: `「${target.label}」の結果は新作・改稿の画面に出ます` });
    onStarted?.();
  } catch (error) {
    notifications.show({ color: "red", title: "更新確認を開始できません", message: errorMessage(error) });
  }
}
