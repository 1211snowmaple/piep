import { useEffect, useRef, useState } from "react";
import { Alert, Badge, Box, Button, Card, Group, Progress, Text, ThemeIcon } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAppNavigate } from "@/app/router";
import { DangerButton } from "@/components/DangerButton";
import { PageHeader } from "@/components/PageHeader";
import { requestOperationCancel, startOperation, type OperationController } from "@/features/jobs/operationJobs";
import { errorMessage, formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import {
  cancelEntityProfileRepair,
  getEntityProfileRepairStatus,
  repairIncompleteEntityProfiles,
  type EntityProfileRepairProgress,
} from "@/services/dbApi";
import { onTauriEvent, subscribeTauriEvent } from "@/services/eventBus";
import { getIpc } from "@/services/ipc";
import { OriginalImagesCard } from "./OriginalImagesCard";
import { ShelfDiagnosticsSection } from "./ShelfDiagnostics";

export default function DiagnosticsPage() {
  const unavailableReason = getIpc().maintenanceUnavailableReason;
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const profileRepairOperationRef = useRef<OperationController | null>(null);
  /**
   * 中止は、ほかの操作と同じ道を通す。
   *
   * ここだけ IPC を直に呼んで `void` で捨てていた。失敗しても何も出ず、
   * アクティビティにも「中止しています」の行すら出ない — 押した人には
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
  const profileRepairStatus = useQuery({
    queryKey: ["entity-profile-repair-status"],
    queryFn: getEntityProfileRepairStatus,
    staleTime: 0,
    refetchInterval: (query) => query.state.data?.running ? 2_000 : false,
  });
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
        label: "作者・シリーズ情報を修復",
        detail: "取得しきれていないプロフィールを、残りの分から取り直します",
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
            ? `${formatNumber(result.repaired)}件を修復、${formatNumber(result.remaining)}件は次回再試行できます`
            : `${formatNumber(result.repaired)}件を修復し、未完了はなくなりました`,
        );
      }
      profileRepairOperationRef.current = null;
      setProfileRepairProgress(null);
      await profileRepairStatus.refetch();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["library"] }),
        queryClient.invalidateQueries({ queryKey: ["entity"] }),
      ]);
      notifications.show({
        color: result.canceled ? "gray" : result.remaining ? "yellow" : "green",
        title: result.stoppedReason ? "修復を一時停止しました" : result.canceled ? "プロフィール修復を中止しました" : "プロフィール修復が完了しました",
        message: result.stoppedReason ?? (result.remaining
          ? `${formatNumber(result.repaired)}件を修復しました。残り${formatNumber(result.remaining)}件は、再実行すると続きから確認します。`
          : `${formatNumber(result.repaired)}件を修復しました。`),
      });
    },
    onError: (error) => {
      profileRepairOperationRef.current = null;
      setProfileRepairProgress(null);
      notifications.show({ color: "red", title: "作者・シリーズ情報を修復できません", message: errorMessage(error) });
    },
  });
  profileRepairRetryRef.current = () => profileRepair.mutate();
  const repairProgress = profileRepairProgress ?? profileRepairStatus.data?.progress;
  const profileRunning = profileRepair.isPending || Boolean(profileRepairStatus.data?.running);

  return <div>
    <PageHeader title="診断とメンテナンス" description="保存状態を確認し、見つかった問題に合わせて修復します。" />
    {unavailableReason && <Text size="sm" c="dimmed" mt="sm">{unavailableReason}</Text>}
    <ShelfDiagnosticsSection busy={profileRunning} />
    {profileRepairStatus.error && <Alert mt="lg" color="red" icon={<Icons.warning size={IconSize.nav} />} title="作者・シリーズ情報の状態を確認できません">
      <Group justify="space-between"><Text size="sm">{errorMessage(profileRepairStatus.error)}</Text><Button size="xs" variant="default" onClick={() => profileRepairStatus.refetch()}>再確認</Button></Group>
    </Alert>}
    {profileRepairStatus.data && (profileRepairStatus.data.totalCount > 0 || repairProgress) && <Card p="lg" mt="lg" className="maintenance-integrity-card">
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        <Group align="flex-start" wrap="nowrap" miw={0}>
          <ThemeIcon variant="light" color={profileRepairStatus.data.totalCount ? "yellow" : "green"}>{profileRepairStatus.data.totalCount ? <Icons.warning size={IconSize.menu} /> : <Icons.success size={IconSize.menu} />}</ThemeIcon>
          <Box miw={0}>
            <Group gap="xs">
              <Text fw={720}>作者・シリーズ情報</Text>
              <Badge color={profileRepairStatus.data.totalCount ? "yellow" : "green"} variant="light">{profileRepairStatus.data.totalCount ? `${formatNumber(profileRunning && repairProgress ? Math.max(0, repairProgress.total - repairProgress.repaired) : profileRepairStatus.data.totalCount)}件 未取得` : "取得済み"}</Badge>
            </Group>
            <Text size="xs" c="dimmed" mt={5}>{profileRepairStatus.data.totalCount ? "作品との紐付けは保存済みです。未取得の紹介文やシリーズ情報を接続先から取得します。" : "保存済み作品から参照される情報はすべて取得済みです。"}</Text>
            {!profileRunning && profileRepairStatus.data.totalCount > 0 && <Text size="xs" c="dimmed" mt="xs">作者 {formatNumber(profileRepairStatus.data.personCount)} · シリーズ {formatNumber(profileRepairStatus.data.seriesCount)}</Text>}
          </Box>
        </Group>
        {profileRepairStatus.data.totalCount > 0 && (profileRunning
          ? <DangerButton leftSection={<Icons.stop size={IconSize.menu} />} onClick={cancelProfileRepair}>中止</DangerButton>
          : <Button leftSection={<Icons.retry size={IconSize.menu} />} disabled={Boolean(unavailableReason)} title={unavailableReason} onClick={() => profileRepair.mutate()}>残件を修復</Button>)}
      </Group>
      {repairProgress && <Box mt="md">
        <Group justify="space-between" mb={6} wrap="nowrap"><Text size="xs" c="dimmed" className="line-clamp-1" title={repairProgress.activeLabel ?? undefined}>{repairProgress.activeLabel ? `${repairProgress.phase === "checked" ? "確認済み" : "確認中"}: ${repairProgress.activeLabel}` : profileRunning ? "修復を準備しています" : repairProgress.phase === "canceled" ? "停止しました" : repairProgress.phase === "paused" ? "一時停止しました" : "今回の修復が完了しました"}</Text><Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>{formatNumber(repairProgress.completed)} / {formatNumber(repairProgress.total)}</Text></Group>
        <Progress value={repairProgress.total ? repairProgress.completed / repairProgress.total * 100 : 0} animated={profileRunning} />
        <Text size="xs" c="dimmed" mt={6}>取得済み {formatNumber(repairProgress.repaired)}件 · 取得できなかった項目 {formatNumber(repairProgress.failed)}件</Text>
        {repairProgress.error && <Text size="xs" c="red" mt={6}>{repairProgress.error}</Text>}
        {repairProgress.failed > 0 && <Button size="xs" variant="subtle" mt={6} onClick={() => navigate("/operations")}>失敗の詳細</Button>}
      </Box>}
    </Card>}
    <OriginalImagesCard />
  </div>;
}
