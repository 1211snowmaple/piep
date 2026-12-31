import { useEffect, useRef, useState } from "react";
import { Anchor, Box, Button, Progress, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DangerButton } from "@/components/DangerButton";
import { SettingRow } from "@/components/SettingRow";
import { useAppNavigate } from "@/app/router";
import { requestOperationCancel, startOperation, type OperationController } from "@/features/jobs/operationJobs";
import { errorMessage, formatNumber } from "@/lib/format";
import { cancelOriginalImageUpgrade, type OriginalImageProgress } from "@/services/dbApi";
import { onTauriEvent, subscribeTauriEvent } from "@/services/eventBus";
import { getIpc } from "@/services/ipc";
import { shelfOriginalImageStatus, shelfUpgradeImagesToOriginal } from "@/services/shelfHealthApi";
import { invalidateShelf } from "@/features/library/shelf";

export const useOriginalImageStatus = () => useQuery({
  queryKey: ["original-image-status"],
  queryFn: shelfOriginalImageStatus,
  staleTime: 0,
  refetchInterval: (query) => query.state.data?.running ? 2_000 : false,
});

/**
 * 縮小版で保存された表紙・挿絵（pixiv と FANBOX の表紙）を、原寸に取り直す。
 *
 * 以前の保存は表紙を 240x480 の縮小版で、本文から参照したイラストを
 * 1200px の版で持っていた。取りに行くのは画像サーバーだけで、
 * アカウントの通信は増えない。
 */
export function OriginalImagesRow() {
  const unavailableReason = getIpc().maintenanceUnavailableReason;
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const operationRef = useRef<OperationController | null>(null);
  const retryRef = useRef<() => void>(() => undefined);
  const [liveProgress, setLiveProgress] = useState<OriginalImageProgress | null>(null);
  const status = useOriginalImageStatus();
  const refetchStatus = status.refetch;
  useEffect(() => {
    return subscribeTauriEvent<OriginalImageProgress>("original-image-upgrade-progress", ({ payload }) => {
      setLiveProgress(payload);
      if (payload.phase === "complete" || payload.phase === "canceled" || payload.phase === "paused") void refetchStatus();
    });
  }, [refetchStatus]);

  const cancel = () => {
    const operation = operationRef.current;
    if (operation) { void requestOperationCancel(operation.id); return; }
    void cancelOriginalImageUpgrade().catch((error) =>
      notifications.show({ color: "red", title: "中止できません", message: errorMessage(error) }));
  };

  const upgrade = useMutation({
    mutationFn: async () => {
      const total = status.data ? status.data.covers + status.data.illustrations : null;
      operationRef.current = startOperation({
        kind: "maintenance",
        label: "原寸の画像に置き換える",
        detail: "縮小版で保存された表紙と挿絵を、原寸に置き換えます",
        total,
        onCancel: async () => { await cancelOriginalImageUpgrade(); },
        onRetry: () => retryRef.current(),
      });
      const dispose = await onTauriEvent<OriginalImageProgress>("original-image-upgrade-progress", ({ payload }) => {
        operationRef.current?.progress(
          payload.completed,
          payload.total,
          payload.activeLabel ? `確認中: ${payload.activeLabel}` : undefined,
        );
        if (payload.error) operationRef.current?.log(`${payload.activeLabel ?? "画像"}: ${payload.error}`, "warn");
      });
      try {
        return await shelfUpgradeImagesToOriginal();
      } catch (error) {
        operationRef.current?.fail(error);
        throw error;
      } finally {
        dispose();
      }
    },
    onSuccess: async (result) => {
      const summary = `原寸 ${formatNumber(result.upgraded)}枚`
        + (result.unavailable ? `、取得元に無く縮小版のまま ${formatNumber(result.unavailable)}枚` : "")
        + (result.failed ? `、失敗 ${formatNumber(result.failed)}枚` : "");
      if (result.stoppedReason) operationRef.current?.fail(result.stoppedReason);
      else if (result.canceled) operationRef.current?.cancel(`${formatNumber(result.attempted)}枚を確認した時点で中止しました（${summary}）`);
      else operationRef.current?.complete(summary);
      operationRef.current = null;
      setLiveProgress(null);
      await status.refetch();
      // 取り直した作品の表紙が一覧と作品の画面に出るよう、棚の問い合わせを捨てる。
      if (result.upgraded > 0) await invalidateShelf(queryClient);
      notifications.show({
        color: result.stoppedReason ? "yellow" : result.canceled ? "gray" : "green",
        title: result.stoppedReason ? "置き換えを一時停止しました" : result.canceled ? "置き換えを中止しました" : "原寸の画像に置き換えました",
        message: result.stoppedReason ?? `${summary}。`,
      });
    },
    onError: (error) => {
      operationRef.current = null;
      setLiveProgress(null);
      notifications.show({ color: "red", title: "原寸の画像に置き換えられません", message: errorMessage(error) });
    },
  });
  retryRef.current = () => upgrade.mutate();

  const data = status.data;
  const progress = liveProgress ?? data?.progress ?? null;
  const running = upgrade.isPending || Boolean(data?.running);
  const remaining = data ? data.covers + data.illustrations : 0;
  if (!data || (remaining === 0 && !progress)) return null;
  return <SettingRow
    label="画像の画質"
    description={remaining
      ? `表紙${formatNumber(data.covers)}枚・挿絵${formatNumber(data.illustrations)}枚が縮小版です。取得元に無い画像は、縮小版のまま残ります`
      : "保存した表紙と挿絵は、すべて原寸です"}
    control={remaining > 0 && (running
      ? <DangerButton onClick={cancel}>中止</DangerButton>
      : <Button variant="default" disabled={Boolean(unavailableReason)} title={unavailableReason} onClick={() => upgrade.mutate()}>原寸の画像に置き換える</Button>)}
  >
    {progress && <div className="maintenance-progress">
      <div className="maintenance-progress__line"><span title={progress.activeLabel ?? undefined}>{progress.activeLabel
        ? `${progress.phase === "checked" ? "確認済み" : "確認中"}: ${progress.activeLabel}`
        : running ? "取得の準備をしています" : progress.phase === "canceled" ? "中止しました" : progress.phase === "paused" ? "一時停止しました" : "今回の置き換えが終わりました"}</span>
        <span>{formatNumber(progress.completed)} / {formatNumber(progress.total)}</span></div>
      <Progress size="sm" value={progress.total ? progress.completed / progress.total * 100 : 0} animated={running} aria-label="原寸の画像への置き換えの進み具合" />
      <div className="maintenance-progress__line"><span>原寸 {formatNumber(progress.upgraded)}枚・取得元に無し {formatNumber(progress.unavailable)}枚・失敗 {formatNumber(progress.failed)}枚</span></div>
      {progress.error && <Text size="xs" c="red">{progress.error}</Text>}
      {!running && (progress.misses?.length ?? 0) > 0 && <Box mt="xs">
        <Text size="xs" fw={650} mb={4}>原寸にできなかった作品</Text>
        <Box component="ul" className="original-image-misses">
          {progress.misses.map((miss) => <li key={miss.workId}>
            <Text size="xs" c={miss.failed ? "red" : "dimmed"} span style={{ flexShrink: 0 }}>{miss.failed ? "失敗" : "取得元に無し"}</Text>
            <Box miw={0}>
              <Anchor component="button" type="button" size="xs" className="line-clamp-1" title={miss.title} onClick={() => navigate(`/works/${miss.workId}`)}>
                {miss.title || `${miss.provider} ${miss.externalKey}`}
              </Anchor>
              {miss.reason && <Text size="xs" c="dimmed">{miss.reason}</Text>}
            </Box>
          </li>)}
        </Box>
      </Box>}
    </div>}
  </SettingRow>;
}
