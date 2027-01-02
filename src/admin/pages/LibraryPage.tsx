import { useEffect, useState, type FormEvent } from "react";
import { ActionIcon, Alert, Button, Group, Loader, Menu, Modal, NumberInput, Skeleton, Stack, Switch, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { EmptyState } from "@/components/AsyncState";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { SettingRow } from "@/components/SettingRow";
import { SettingsGroup } from "@/features/settings/SettingsParts";
import { formatNumber, dayTime } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { backupPlan, backupProblems, backupState, stoppedCopying, type ServerBackup, type ServerBackupCopy, type ServerBackupList } from "@/lib/serverBackup";
import { adminApi, failureMessage, type AdminStatus } from "../api";
import { bytes, LOW_FREE_BYTES, shipmentLabel } from "../format";
import type { Restart } from "./SettingsPage";
import { CodeLine, copyText, Facts, LoadFailed, PageHead, showFailure, useReauth, useStatus } from "../shared";
import { TimeField } from "@/components/TimeField";

function headline(data: AdminStatus | undefined): Pick<Parameters<typeof PageHead>[0], "status" | "sub" | "tone" | "icon"> {
  if (!data) return { status: "状態を確認しています" };
  const { shipment, backup, shelf } = data;
  if (shipment?.state === "receiving" || shipment?.state === "assembling" || (shipment?.state === "ready" && shipment.restarting)) {
    return { status: `ライブラリを${shipmentLabel(shipment)}`, icon: <Loader size={14} /> };
  }
  if (shipment?.state === "ready") return { status: "再起動すると、同期した内容に切り替わります", sub: "数秒間、携帯から接続できません", tone: "warn" };
  if (shipment?.state === "failed") return { status: "ライブラリを同期できませんでした", sub: shipment.error ?? "デスクトップ版から、もう一度同期してください", tone: "bad" };
  if (!shelf) return { status: "ライブラリはまだありません", sub: "デスクトップ版の「設定 → サーバー」で同期してください", tone: "info" };
  if (!backup) return { status: "同期は済んでいます", tone: "ok" };
  if (backup.running) return { status: backupState(backup), icon: <Loader size={14} /> };
  const problem = backupProblems(backup)[0];
  if (problem) return { status: problem, tone: "bad" };
  if (stoppedCopying(backup)) return { status: "前回のバックアップは中止しました", tone: "info" };
  return backup.lastAt ? { status: "同期もバックアップも済んでいます", tone: "ok" } : { status: "まだバックアップしていません", tone: "info" };
}

function PlanDialog({ backup, opened, onClose }: { backup: ServerBackup; opened: boolean; onClose: () => void }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<{ time: string; keep: number | string; weekly: number | string }>(backup);
  const [pending, setPending] = useState(false);
  const { enabled, time, keep, weekly } = backup;
  // 開いている間の読み直しで、書きかけを消さない。
  useEffect(() => { if (!opened) setDraft({ time, keep, weekly }); }, [opened, time, keep, weekly]);
  const complete = draft.time !== "" && draft.keep !== "" && draft.weekly !== "";
  const keepProblem = outOfRange(draft.keep, 1, 30, "日分");
  const weeklyProblem = outOfRange(draft.weekly, 0, 52, "週分");
  const dirty = draft.time !== time || draft.keep !== keep || draft.weekly !== weekly;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    try {
      await adminApi.setBackupSettings({ enabled, time: draft.time, keep: Number(draft.keep), weekly: Number(draft.weekly) });
      await client.invalidateQueries({ queryKey: ["status"] });
      onClose();
    } catch (error) {
      showFailure(error);
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal opened={opened} onClose={onClose} centered title="時刻と残す数">
      <form onSubmit={(event) => void save(event)}>
        <Stack gap="md">
          <TimeField label="作成する時刻" disabled={false} value={draft.time} onChange={(value) => setDraft((current) => ({ ...current, time: value }))} />
          <Group grow gap="sm" align="flex-start">
            <NumberInput label="日ごとに残す数" min={1} max={30} clampBehavior="none" error={keepProblem} allowDecimal={false} suffix="日分" value={draft.keep} onChange={(value) => setDraft((current) => ({ ...current, keep: value }))} />
            <NumberInput label="週ごとに残す数" min={0} max={52} clampBehavior="none" error={weeklyProblem} allowDecimal={false} suffix="週分" value={draft.weekly} onChange={(value) => setDraft((current) => ({ ...current, weekly: value }))} />
          </Group>
          <Text size="sm" c="dimmed">数を減らすと、次のバックアップのあとに古いものから消えます。</Text>
          <Group justify="flex-end" gap={8}>
            <Button variant="default" onClick={onClose}>キャンセル</Button>
            <Button type="submit" loading={pending} disabled={!dirty || !complete || Boolean(keepProblem ?? weeklyProblem)}>保存</Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

/** 打った数と違う数で黙って保存しない。減った分のバックアップが消える。 */
const outOfRange = (value: number | string, min: number, max: number, unit: string) =>
  value === "" || (Number(value) >= min && Number(value) <= max) ? null : `${min}〜${max}${unit}で入力してください`;

function FolderDialog({ list, opened, onClose }: { list: ServerBackupList; opened: boolean; onClose: () => void }) {
  const client = useQueryClient();
  const { confirmed, asking } = useReauth();
  const [folder, setFolder] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => { if (opened) { setFolder(list.folder); setProblem(null); } }, [opened, list.folder]);
  const save = async (next: string | null) => {
    setPending(true);
    setProblem(null);
    try {
      const done = await confirmed(async () => { await adminApi.setBackupFolder(next); return true; });
      if (!done) return;
      notifications.show({ message: "保存先を変更しました。次のバックアップから使います。" });
      await Promise.all(["status", "backups"].map((key) => client.invalidateQueries({ queryKey: [key] })));
      onClose();
    } catch (error) {
      setProblem(failureMessage(error));
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal opened={opened} onClose={onClose} closeOnEscape={!asking} centered title="バックアップの保存先">
      <form onSubmit={(event) => { event.preventDefault(); void save(folder.trim()); }}>
        <Stack gap="md">
          <TextInput
            label="サーバーのPCのフォルダー"
            description="別のドライブに置くと、ライブラリのドライブが壊れてもバックアップが残ります。変更した後の最初の1回は、ライブラリ全体をコピーします。"
            value={folder}
            error={problem}
            onChange={(event) => { setFolder(event.currentTarget.value); setProblem(null); }}
            data-autofocus
          />
          {list.copies.length > 0 && <Text size="sm" c="dimmed">今の保存先にある{list.copies.length}回分は、そのまま残ります。</Text>}
          <Group justify="flex-end" gap={8}>
            {!list.defaultFolder && <Button variant="default" mr="auto" disabled={pending} onClick={() => void save(null)}>はじめの場所に戻す</Button>}
            <Button variant="default" onClick={onClose}>キャンセル</Button>
            <Button type="submit" loading={pending} disabled={!folder.trim() || folder.trim() === list.folder}>保存先を変更</Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

function CopyTable({ copies, running }: { copies: ServerBackupCopy[]; running: boolean }) {
  const client = useQueryClient();
  const { confirmed } = useReauth();
  const [restoring, setRestoring] = useState<ServerBackupCopy | null>(null);
  const label = (copy: ServerBackupCopy) => copy.at ? dayTime(copy.at) : copy.name;
  const remove = (copy: ServerBackupCopy) => modals.openConfirmModal({
    title: "バックアップを削除しますか？",
    children: <Text size="sm">{label(copy)}の分を削除します。{copies.length > 1 ? `ほかの${copies.length - 1}回分は残ります。` : "これが最後のバックアップです。"}削除したバックアップは元に戻せません。</Text>,
    labels: { confirm: "バックアップを削除", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => {
      void confirmed(() => adminApi.removeBackup(copy.name))
        .then(() => Promise.all(["status", "backups", "storage"].map((key) => client.invalidateQueries({ queryKey: [key] }))))
        .catch(showFailure);
    },
  });
  return (
    <>
      <table className="adm-table" data-inset aria-label="残っているバックアップ">
        <thead><tr><th>作成日時</th><th className="adm-end" data-only-wide>作品数</th><th className="adm-end" data-only-wide>増えた分</th><th aria-label="操作" /></tr></thead>
        <tbody>
          {copies.map((copy) => (
            <tr key={copy.name}>
              <td className="adm-num">
                {label(copy)}
                <small data-only-narrow>{[copy.works !== null && `${formatNumber(copy.works)}作品`, copy.addedBytes !== null && `増えた分 ${bytes(copy.addedBytes)}`].filter(Boolean).join("・")}</small>
              </td>
              <td className="adm-end" data-only-wide>{copy.works === null ? "—" : formatNumber(copy.works)}</td>
              <td className="adm-end" data-only-wide>{copy.addedBytes === null ? "—" : bytes(copy.addedBytes)}</td>
              <td className="adm-act">
                <Menu position="bottom-end" width={220}>
                  <Menu.Target><ActionIcon size={36} variant="subtle" color="gray" aria-label={`${label(copy)}のバックアップの操作`}><Icons.more size={IconSize.menu} /></ActionIcon></Menu.Target>
                  <Menu.Dropdown>
                    <Menu.Item leftSection={<Icons.restore size={IconSize.menu} />} onClick={() => setRestoring(copy)}>復元の方法</Menu.Item>
                    <Menu.Item leftSection={<Icons.copy size={IconSize.menu} />} onClick={() => void copyText(copy.name)}>名前をコピー</Menu.Item>
                    <Menu.Divider />
                    <Menu.Item color="red" leftSection={<Icons.delete size={IconSize.menu} />} disabled={running} onClick={() => remove(copy)}>削除</Menu.Item>
                  </Menu.Dropdown>
                </Menu>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <Modal opened={restoring !== null} onClose={() => setRestoring(null)} centered size="lg" title={restoring && `${label(restoring)}の状態に復元`}>
        {restoring && (
          <Stack gap="md">
            <Text size="sm">サーバーのPCでサーバーを停止し、次を実行してから起動してください。復元する前に、今のライブラリもバックアップします。</Text>
            <CodeLine label="コマンドをコピー">{`piep-server restore --data <置き場所> --snapshot ${restoring.name}`}</CodeLine>
          </Stack>
        )}
      </Modal>
    </>
  );
}

function Backups({ data }: { data: AdminStatus }) {
  const client = useQueryClient();
  const backup = data.backup ?? null;
  const list = useQuery({ queryKey: ["backups"], queryFn: adminApi.backups, enabled: backup !== null });
  const [dialog, setDialog] = useState<"plan" | "folder" | null>(null);
  const [switching, setSwitching] = useState(false);
  // 作り終えたら、増えた一つを一覧に出す。
  const { copies = 0, running = false } = backup ?? {};
  useEffect(() => { void client.invalidateQueries({ queryKey: ["backups"] }); }, [client, copies, running]);
  if (!backup) {
    return <SettingsGroup title="バックアップ" bare><EmptyState icon={Icons.database} title="バックアップはまだありません" description="ライブラリを同期すると、作成できるようになります。" /></SettingsGroup>;
  }
  const toggle = async (enabled: boolean) => {
    setSwitching(true);
    try {
      await adminApi.setBackupSettings({ enabled, time: backup.time, keep: backup.keep, weekly: backup.weekly });
      await client.invalidateQueries({ queryKey: ["status"] });
    } catch (error) {
      showFailure(error);
    } finally {
      setSwitching(false);
    }
  };
  return (
    <SettingsGroup title="バックアップ" description="ライブラリ全体のコピーです。変わっていないデータは前のバックアップと共有するので、増えるのは変わった分だけです。">
      <SettingRow
        label="毎日バックアップする"
        descriptionId="backup-plan"
        description={backupPlan(backup)}
        control={<>
          <Button variant="default" onClick={() => setDialog("plan")}>時刻と残す数</Button>
          <Switch aria-label="毎日バックアップする" aria-describedby="backup-plan" checked={backup.enabled} disabled={switching} onChange={(event) => void toggle(event.currentTarget.checked)} />
        </>}
      />
      <SettingRow
        label="保存先"
        description={list.data ? <><span className="adm-path">{list.data.folder}</span>{list.data.sameDrive ? "（ライブラリと同じドライブ）" : ""}{list.data.unreachable ? <span className="settings-error"> 開けません。ドライブがつながっているか確かめるか、別の場所に変えてください。</span> : <>・空き容量 <span className={typeof list.data.freeBytes === "number" && list.data.freeBytes < LOW_FREE_BYTES ? "settings-error" : undefined}>{bytes(list.data.freeBytes)}</span></>}</> : list.isError ? "読み込めませんでした" : "確認しています"}
        control={<Button variant="default" disabled={!list.data} onClick={() => setDialog("folder")}>変更</Button>}
      />
      {list.isPending ? <div className="setting-row"><Skeleton height={160} /></div> : list.isError && !list.data ? <div className="setting-row"><LoadFailed query={list} /></div> : list.data && list.data.copies.length > 0 ? <CopyTable copies={list.data.copies} running={running} /> : list.data && !list.data.unreachable && <div className="setting-row"><Text className="adm-none">{running ? "最初のバックアップを作っています。ライブラリの大きさによって、時間がかかります。" : "まだありません。"}</Text></div>}
      <PlanDialog backup={backup} opened={dialog === "plan"} onClose={() => setDialog(null)} />
      {list.data && <FolderDialog list={list.data} opened={dialog === "folder"} onClose={() => setDialog(null)} />}
    </SettingsGroup>
  );
}

export function LibraryPage({ onRestart }: { onRestart: (restart: Restart) => void }) {
  const status = useStatus();
  const client = useQueryClient();
  const { confirmed } = useReauth();
  const storage = useQuery({ queryKey: ["storage"], queryFn: adminApi.storage, staleTime: 60_000 });
  const [pending, setPending] = useState(false);
  const [details, setDetails] = useState(false);
  const data = status.data;
  const shelf = data?.shelf;
  const waitsRestart = data?.shipment?.state === "ready" && !data.shipment.restarting;
  const perform = async (action: () => Promise<unknown>) => {
    setPending(true);
    try {
      await action();
      await client.invalidateQueries({ queryKey: ["status"] });
    } catch (error) {
      showFailure(error);
    } finally {
      setPending(false);
    }
  };
  const askRestart = () => modals.openConfirmModal({
    title: "再起動しますか？",
    children: <Text size="sm">数秒間、携帯から接続できません。起動すると、同期した内容に切り替わります。</Text>,
    labels: { confirm: "再起動", cancel: "キャンセル" },
    onConfirm: () => void perform(async () => {
      const startedAt = data?.startedAt ?? null;
      const done = await confirmed(async () => { await adminApi.restart(); return true; });
      if (done) onRestart({ startedAt, expected: null, moveTo: null });
    }),
  });
  const admin = data?.devices.find((device) => device.role === "admin");
  const used = storage.data && storage.data.contentBytes + storage.data.databaseBytes + storage.data.indexBytes;
  const free = storage.data?.freeBytes;
  return (
    <>
      <PageHead
        title="ライブラリとバックアップ"
        {...headline(data)}
        actions={waitsRestart
          ? <Button w={148} loading={pending} onClick={askRestart}>再起動</Button>
          : data?.backup?.running
          ? <DangerButton w={148} aria-label="バックアップを中止" loading={pending || data.backup.stopping} onClick={() => void perform(adminApi.cancelBackUp)}>中止</DangerButton>
          : <Button w={148} variant="default" loading={pending} disabled={!data?.backup} onClick={() => void perform(adminApi.backUp)}>今すぐバックアップ</Button>}
      />
      <div className="adm-side">
        <div>{data ? <Backups data={data} /> : <Skeleton height={320} radius="lg" mt={24} />}</div>
        <div>
          <SettingsGroup title="ライブラリ" bare action={shelf ? <Button size="xs" variant="default" onClick={() => setDetails(true)}>詳しい情報</Button> : undefined}>
            <Facts items={[
              ["作品", !data ? "—" : shelf ? `${formatNumber(Number(shelf.works))}作品` : "まだありません"],
              ["最終同期", data?.syncedAt ? dayTime(data.syncedAt) : "—"],
              ["同期するPC", admin?.name || "—"],
            ]} />
          </SettingsGroup>
          <SettingsGroup title="容量" bare>
            {storage.isPending ? <Skeleton height={150} /> : !storage.data ? <LoadFailed query={storage} /> : (
              <Facts items={[
                ["使用容量", bytes(used)],
                ["本文と画像", bytes(storage.data.contentBytes)],
                ["検索データ", bytes(storage.data.indexBytes)],
                ["データベース", bytes(storage.data.databaseBytes)],
                ["空き容量", bytes(free), typeof free === "number" && free < LOW_FREE_BYTES ? "bad" : undefined],
              ]} />
            )}
          </SettingsGroup>
          <Text size="sm" c="dimmed" mt="md">作品の追加や削除は、デスクトップ版で行います。</Text>
        </div>
      </div>
      <Modal opened={details && Boolean(shelf)} onClose={() => setDetails(false)} centered title="ライブラリの詳しい情報">
        {shelf && (
          <Stack gap="md">
            <div><Text size="sm" c="dimmed" mb={4}>ライブラリの UUID</Text><CodeLine label="ライブラリの UUID をコピー">{shelf.libraryId}</CodeLine></div>
            <div><Text size="sm" c="dimmed" mb={4}>同期の世代</Text><CodeLine label="同期の世代をコピー">{shelf.syncEpoch}</CodeLine></div>
            <Alert color="gray" variant="light">問い合わせるときや、別のサーバーと見分けるときに使います。</Alert>
          </Stack>
        )}
      </Modal>
    </>
  );
}
