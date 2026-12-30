import { useState, type ReactNode } from "react";
import { Alert, Button, Code, Group, Modal, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ActionRow } from "@/components/ActionRow";
import { DangerButton } from "@/components/DangerButton";
import { Icons, IconSize } from "@/lib/icons";
import { errorMessage, formatBytes, formatDate, formatNumber } from "@/lib/format";
import { openSingleDialog } from "@/services/dialogApi";
import { startOperation, useOperationJobs } from "@/features/jobs/operationJobs";
import { SettingRow } from "@/components/SettingRow";
import { openFilesystemPath } from "@/services/openerApi";
import { SettingsGroup, SettingsHead } from "./SettingsParts";
import {
  shelfBackup,
  shelfCancelRestore,
  shelfImportArchive,
  shelfInspectBackup,
  shelfRestoreState,
  shelfScheduleRestore,
  type ShelfArchiveImport,
  type ShelfBackupInspection,
} from "@/services/shelfBackupApi";

/** 取り込みの結果を一文にする。数の無い項目は言わない。 */
function archiveImportMessage(result: ShelfArchiveImport): string {
  const parts = [
    result.added ? `${formatNumber(result.added)}作品を足しました` : "",
    result.restored ? `${formatNumber(result.restored)}作品をライブラリに戻しました` : "",
    result.already ? `${formatNumber(result.already)}作品はすでにライブラリにあります` : "",
    result.conflicts ? `${formatNumber(result.conflicts)}作品は同じ作品が別に保存し直されているため足していません` : "",
  ].filter(Boolean);
  return parts.length ? `${parts.join("。")}。` : "取り込む作品はありませんでした。";
}

function backupDate(date: Date): string {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

/** 区切り文字はフォルダーの書き方に合わせる（Windows は `\`）。 */
function join(directory: string, name: string): string {
  const separator = directory.includes("\\") && !directory.includes("/") ? "\\" : "/";
  return `${directory.replace(/[\\/]+$/, "")}${separator}${name}`;
}

const useRestoreState = () => useQuery({ queryKey: ["shelf-restore-state"], queryFn: shelfRestoreState });

/**
 * 「保存とバックアップ」の題と、復元の予定・前回の結果。
 *
 * 予定の知らせを箱で出すと、取り消したときに下の行が全部上がる。題の下の一行で言う。
 */
export function ShelfBackupHead() {
  const queryClient = useQueryClient();
  const state = useRestoreState();
  const backups = useOperationJobs().filter((job) => job.kind === "backup" && job.status === "completed" && job.finishedAt);
  const cancel = useMutation({
    mutationFn: shelfCancelRestore,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["shelf-restore-state"] }),
    onError: (error) => notifications.show({ color: "red", title: "復元を取り消せません", message: errorMessage(error) }),
  });
  const pending = state.data?.pending ?? null;
  const last = state.data?.last ?? null;
  const title = "保存とバックアップ";
  if (pending) return <SettingsHead title={title} tone="info" status="次に起動したときに復元します" sub={<span className="settings-path">{pending.backup}</span>}
    actions={<DangerButton loading={cancel.isPending} onClick={() => cancel.mutate()}>復元を取り消す</DangerButton>} />;
  if (last?.error) return <SettingsHead title={title} tone="bad" status="前回の復元はできませんでした" sub={last.error} />;
  if (last) return <SettingsHead title={title} tone="ok" status={`${formatDate(new Date(last.finishedAt * 1000).toISOString(), true)}に復元しました`} />;
  const latest = backups.map((job) => job.finishedAt as string).sort().pop();
  return <SettingsHead title={title} status={latest ? "" : "保存先の確認、バックアップの作成と復元"} sub={latest ? `前回のバックアップ ${formatDate(latest, true)}` : undefined} />;
}

/**
 * 棚のバックアップと復元。
 *
 * バックアップは棚そのものの写し（フォルダー一つ）で、作ったときに全体を検査する。復元は開いている棚を
 * 入れ替えることになるので、検査を通った写しを予約し、次に起動したときに入れ替える。今の棚は消さずに
 * 隣へ退け、選んだ写しも手元に残る。
 *
 * 作者・シリーズのアーカイブ（棚の部分写し）を選んだときは、入れ替えずに今の棚へ取り込む。今の棚に
 * 無い作品だけを足し、ある作品・記録は変えない。
 */
export function ShelfBackupCard({ runtime, busy, children }: { runtime: boolean; busy: boolean; children?: ReactNode }) {
  const queryClient = useQueryClient();
  const [review, setReview] = useState<ShelfBackupInspection | null>(null);
  const state = useRestoreState();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["shelf-restore-state"] });

  const backup = useMutation({
    mutationFn: async () => {
      const directory = await openSingleDialog({ directory: true, title: "バックアップを置くフォルダー" });
      if (!directory) return null;
      const destination = join(directory, `piep-library-backup-${backupDate(new Date())}-${Date.now().toString(36)}`);
      const operation = startOperation({ kind: "backup", label: "ライブラリのバックアップ", detail: destination, total: null, onRetry: () => backup.mutate() });
      operation.progress(0, null, "ライブラリを写して検査しています");
      try {
        const path = await shelfBackup(destination);
        operation.complete("ライブラリのバックアップを作りました");
        return path;
      } catch (error) {
        operation.fail(error);
        throw error;
      }
    },
    onSuccess: (path) => { if (path) notifications.show({ color: "green", title: "ライブラリのバックアップを作りました", message: path }); },
    onError: (error) => notifications.show({ color: "red", title: "バックアップを作れません", message: errorMessage(error) }),
  });

  const inspect = useMutation({
    mutationFn: async () => {
      const path = await openSingleDialog({ directory: true, title: "復元に使うライブラリのバックアップ・取り込むアーカイブ" });
      if (!path) return null;
      return shelfInspectBackup(path);
    },
    onSuccess: (inspection) => { if (inspection) setReview(inspection); },
    onError: (error) => notifications.show({ color: "red", title: "バックアップを検査できません", message: errorMessage(error) }),
  });

  const schedule = useMutation({
    mutationFn: (path: string) => shelfScheduleRestore(path),
    onSuccess: async () => {
      setReview(null);
      await refresh();
      notifications.show({ color: "green", title: "復元を予約しました", message: "次に起動したとき、ライブラリを入れ替えます。" });
    },
    onError: (error) => notifications.show({ color: "red", title: "復元を予約できません", message: errorMessage(error) }),
  });

  const importArchive = useMutation({
    mutationFn: async (path: string) => {
      const operation = startOperation({ kind: "restore", label: "アーカイブの取り込み", detail: path, total: null });
      operation.progress(0, null, "アーカイブを検査して、ライブラリに無い作品を足しています");
      try {
        const result = await shelfImportArchive(path);
        operation.complete(archiveImportMessage(result));
        return result;
      } catch (error) {
        operation.fail(error);
        throw error;
      }
    },
    onSuccess: async (result) => {
      setReview(null);
      // 棚の中身が変わったので、一覧・数・作者などを読み直す。
      await queryClient.invalidateQueries();
      notifications.show({ color: result.conflicts ? "yellow" : "green", title: "アーカイブを取り込みました", message: archiveImportMessage(result) });
    },
    onError: (error) => notifications.show({ color: "red", title: "アーカイブを取り込めません", message: errorMessage(error) }),
  });

  const pending = state.data?.pending ?? null;
  const working = busy || backup.isPending || inspect.isPending || schedule.isPending || importArchive.isPending;
  const applying = schedule.isPending || importArchive.isPending;
  const chooseDisabled = !runtime || working || Boolean(pending);
  const previous = !pending && state.data?.last && !state.data.last.error ? state.data.last.previous : null;
  return (
    <>
      <SettingsGroup title="バックアップ">
        <SettingRow
          label="バックアップを作成"
          description="ライブラリ全体を一つのフォルダーに保存し、読み込めるかどうかまで確認します"
          control={<Button variant="default" disabled={!runtime || working} loading={backup.isPending} onClick={() => backup.mutate()}>保存先を選んで作成</Button>}
        />
        <SettingRow
          label="バックアップから復元"
          description="次に起動したときに置き換えます。今のライブラリは消さずに、別の場所へ残します"
          control={<Button variant="default" disabled={chooseDisabled} loading={inspect.isPending} onClick={() => inspect.mutate()}>バックアップを選ぶ</Button>}
        />
        {previous && <SettingRow
          label="復元する前のライブラリ"
          description={<span className="settings-path">{previous}</span>}
          control={<Button variant="default" disabled={!runtime} leftSection={<Icons.openFolder size={IconSize.menu} />} onClick={() => openFilesystemPath(previous)}>フォルダーを開く</Button>}
        />}
      </SettingsGroup>
      <SettingsGroup title="作品の読み込み">
        <SettingRow
          label="アーカイブを読み込む"
          description="作者やシリーズを書き出したアーカイブから、ライブラリに無い作品だけを追加します"
          control={<Button variant="default" disabled={chooseDisabled} onClick={() => inspect.mutate()}>アーカイブを選ぶ</Button>}
        />
        {children}
      </SettingsGroup>
      <Modal opened={Boolean(review)} onClose={() => setReview(null)} withCloseButton={!applying} closeOnClickOutside={!applying} closeOnEscape={!applying} title={review?.partial ? "アーカイブの取り込み" : "ライブラリの復元"} size="lg">
        {review?.partial && (
          <Stack gap="sm">
            <Text size="sm">作者・シリーズのアーカイブです。検査を通りました。今のライブラリに無い作品だけを足し、ライブラリにある作品・編集・読書位置はそのままにします。</Text>
            <Code block>{review.path}</Code>
            <Group gap="lg">
              <Text size="sm">作品 {formatNumber(review.works)}件</Text>
              <Text size="sm">ファイル {formatNumber(review.files)}個</Text>
              <Text size="sm">{formatBytes(review.bytes)}</Text>
            </Group>
            {!review.sameLibrary && <Alert color="yellow">今のライブラリとは別のライブラリから作ったアーカイブなので、取り込めません。</Alert>}
            <ActionRow>
              <Button variant="default" disabled={importArchive.isPending} onClick={() => setReview(null)}>キャンセル</Button>
              <Button disabled={!review.sameLibrary} loading={importArchive.isPending} leftSection={<Icons.import size={IconSize.menu} />} onClick={() => importArchive.mutate(review.path)}>このライブラリに取り込む</Button>
            </ActionRow>
          </Stack>
        )}
        {review && !review.partial && (
          <Stack gap="sm">
            <Text size="sm">検査を通りました。次に起動したとき、今のライブラリをこの写しで入れ替えます。</Text>
            <Code block>{review.path}</Code>
            <Group gap="lg">
              <Text size="sm">作品 {formatNumber(review.works)}件</Text>
              <Text size="sm">ファイル {formatNumber(review.files)}個</Text>
              <Text size="sm">{formatBytes(review.bytes)}</Text>
            </Group>
            {!review.sameLibrary && <Alert color="yellow">今のライブラリとは別のライブラリの写しです。入れ替えると、今のライブラリにある作品・編集・読書位置は、この写しの内容になります。</Alert>}
            <Text size="xs" c="dimmed">今のライブラリは消さずに隣へ退けます。選んだ写しもそのまま残ります。</Text>
            <ActionRow>
              <Button variant="default" disabled={schedule.isPending} onClick={() => setReview(null)}>キャンセル</Button>
              <DangerButton loading={schedule.isPending} leftSection={<Icons.import size={IconSize.menu} />} onClick={() => schedule.mutate(review.path)}>次の起動で入れ替える</DangerButton>
            </ActionRow>
          </Stack>
        )}
      </Modal>
    </>
  );
}
