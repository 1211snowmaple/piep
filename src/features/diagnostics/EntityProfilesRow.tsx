import { useEffect, useRef, useState } from "react";
import { Button, Progress, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAppNavigate } from "@/app/router";
import { DangerButton } from "@/components/DangerButton";
import { SettingRow } from "@/components/SettingRow";
import { requestOperationCancel, startOperation, type OperationController } from "@/features/jobs/operationJobs";
import { invalidateShelf } from "@/features/library/shelf";
import { errorMessage, formatNumber } from "@/lib/format";
import {
  cancelEntityProfileRepair,
  getEntityProfileRepairStatus,
  repairIncompleteEntityProfiles,
  type EntityProfileRepairProgress,
} from "@/services/dbApi";
import { onTauriEvent, subscribeTauriEvent } from "@/services/eventBus";
import { getIpc } from "@/services/ipc";

export const useEntityProfileStatus = () => useQuery({
  queryKey: ["entity-profile-repair-status"],
  queryFn: getEntityProfileRepairStatus,
  staleTime: 0,
  refetchInterval: (query) => query.state.data?.running ? 2_000 : false,
});

/** 紹介文などを取得しきれていない作者・シリーズを、残りの分から取り直す行。 */
export function EntityProfilesRow() {
  const unavailableReason = getIpc().maintenanceUnavailableReason;
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const profileRepairOperationRef = useRef<OperationController | null>(null);
  /**
   * 中止は、ほかの操作と同じ道を通す。
   *
   * ここだけ IPC を直に呼んで `void` で捨てていた。失敗しても何も出ず、
   * 処理状況にも「中止しています」の行すら出ない — 押した人には
   * 押せたのかどうかも分からなかった。
   */
  const cancelProfileRepair = () => {
    const operation = profileRepairOperationRef.current;
    if (operation) { void requestOperationCancel(operation.id); return; }
    void cancelEntityProfileRepair().catch((error) =>
      notifications.show({ color: "red", title: "中止できません", message: errorMessage(error) }));
  };
  const profileRepairRetryRef = useRef<() => void>(() => undefined);
  const [profileRepairProgress, setProfileRepairProgress] = useState<EntityProfileRepairProgress | null>(null);
  const profileRepairStatus = useEntityProfileStatus();
  const refetchProfileRepairStatus = profileRepairStatus.refetch;
  useEffect(() => {
    return subscribeTauriEvent<EntityProfileRepairProgress>("entity-profile-repair-progress", ({ payload }) => {
      setProfileRepairProgress(payload);
      if (payload.phase === "complete" || payload.phase === "canceled" || payload.phase === "paused") void refetchProfileRepairStatus();
    });
  }, [refetchProfileRepairStatus]);
  const profileRepair = useMutation({
    mutationFn: async () => {
      profileRepairOperationRef.current = startOperation({
        kind: "maintenance",
        label: "作者・シリーズ情報を再取得",
        detail: "取得できていない紹介文などを、残りの分から取得します",
        total: profileRepairStatus.data?.totalCount ?? null,
        onCancel: async () => { await cancelEntityProfileRepair(); },
        onRetry: () => profileRepairRetryRef.current(),
      });
      const dispose = await onTauriEvent<EntityProfileRepairProgress>("entity-profile-repair-progress", ({ payload }) => {
        setProfileRepairProgress(payload);
        profileRepairOperationRef.current?.progress(
          payload.completed,
          payload.total,
          payload.activeLabel ? `確認中: ${payload.activeLabel}` : undefined,
        );
        if (payload.error) profileRepairOperationRef.current?.log(`${payload.activeLabel ?? "プロフィール"}: ${payload.error}`, "warn");
      });
      try {
        return await repairIncompleteEntityProfiles();
      } catch (error) {
        profileRepairOperationRef.current?.fail(error);
        throw error;
      } finally {
        dispose();
      }
    },
    onSuccess: async (result) => {
      if (result.stoppedReason) {
        profileRepairOperationRef.current?.fail(result.stoppedReason);
      } else if (result.canceled) {
        profileRepairOperationRef.current?.cancel(`${formatNumber(result.attempted)}件を確認した時点で中止しました`);
      } else {
        profileRepairOperationRef.current?.complete(
          result.remaining
            ? `${formatNumber(result.repaired)}件を取得、${formatNumber(result.remaining)}件は次回再試行できます`
            : `${formatNumber(result.repaired)}件を取得し、未完了はなくなりました`,
        );
      }
      profileRepairOperationRef.current = null;
      setProfileRepairProgress(null);
      await profileRepairStatus.refetch();
      await invalidateShelf(queryClient);
      notifications.show({
        color: result.canceled ? "gray" : result.remaining ? "yellow" : "green",
        title: result.stoppedReason ? "取得を一時停止しました" : result.canceled ? "作者・シリーズ情報の取得を中止しました" : "作者・シリーズ情報を取得しました",
        message: result.stoppedReason ?? (result.remaining
          ? `${formatNumber(result.repaired)}件を取得しました。残り${formatNumber(result.remaining)}件は、再実行すると続きから確認します。`
          : `${formatNumber(result.repaired)}件を取得しました。`),
      });
    },
    onError: (error) => {
      profileRepairOperationRef.current = null;
      setProfileRepairProgress(null);
      notifications.show({ color: "red", title: "作者・シリーズ情報を取得できません", message: errorMessage(error) });
    },
  });
  profileRepairRetryRef.current = () => profileRepair.mutate();
  const repairProgress = profileRepairProgress ?? profileRepairStatus.data?.progress;
  const profileRunning = profileRepair.isPending || Boolean(profileRepairStatus.data?.running);

  const data = profileRepairStatus.data;
  if (profileRepairStatus.error) return <SettingRow
    label="作者・シリーズ情報"
    description={<span className="settings-error">状態を確認できませんでした。{errorMessage(profileRepairStatus.error)}</span>}
    control={<Button variant="default" onClick={() => profileRepairStatus.refetch()}>もう一度確認</Button>}
  />;
  if (!data || (data.totalCount === 0 && !repairProgress)) return null;
  const remaining = profileRunning && repairProgress ? Math.max(0, repairProgress.total - repairProgress.repaired) : data.totalCount;
  return <SettingRow
    label="作者・シリーズ情報"
    description={!data.totalCount ? "保存した作品の作者とシリーズの情報は、すべて取得しています"
      : profileRunning ? `残り${formatNumber(remaining)}件の紹介文などを取得しています`
        : `作者${formatNumber(data.personCount)}人・シリーズ${formatNumber(data.seriesCount)}件の紹介文などを取得できていません`}
    control={data.totalCount > 0 && (profileRunning
      ? <DangerButton onClick={cancelProfileRepair}>中止</DangerButton>
      : <Button variant="default" disabled={Boolean(unavailableReason)} title={unavailableReason} onClick={() => profileRepair.mutate()}>{`残り${formatNumber(data.totalCount)}件を再取得`}</Button>)}
  >
    {repairProgress && <div className="maintenance-progress">
      <div className="maintenance-progress__line"><span title={repairProgress.activeLabel ?? undefined}>{repairProgress.activeLabel ? `${repairProgress.phase === "checked" ? "確認済み" : "確認中"}: ${repairProgress.activeLabel}` : profileRunning ? "取得の準備をしています" : repairProgress.phase === "canceled" ? "中止しました" : repairProgress.phase === "paused" ? "一時停止しました" : "今回の取得が終わりました"}</span><span>{formatNumber(repairProgress.completed)} / {formatNumber(repairProgress.total)}</span></div>
      <Progress size="sm" value={repairProgress.total ? repairProgress.completed / repairProgress.total * 100 : 0} animated={profileRunning} aria-label="作者・シリーズ情報の取得の進み具合" />
      <div className="maintenance-progress__line"><span>取得済み {formatNumber(repairProgress.repaired)}件・取得できなかった項目 {formatNumber(repairProgress.failed)}件</span>
        {repairProgress.failed > 0 && <Button size="compact-xs" variant="default" onClick={() => navigate("/operations")}>失敗の詳細</Button>}</div>
      {repairProgress.error && <Text size="xs" c="red">{repairProgress.error}</Text>}
    </div>}
  </SettingRow>;
}
