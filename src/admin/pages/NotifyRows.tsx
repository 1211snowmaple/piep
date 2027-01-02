import { useEffect, useState, type FormEvent } from "react";
import { ActionIcon, Button, Checkbox, Group, Menu, Modal, NumberInput, SegmentedControl, Skeleton, Stack, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DANGER_CONFIRM } from "@/components/DangerButton";
import { SettingRow } from "@/components/SettingRow";
import { SettingsGroup } from "@/features/settings/SettingsParts";
import { Icons, IconSize } from "@/lib/icons";
import { adminApi, failureMessage, type NotifyEvent, type NotifyKind, type NotifyTarget } from "../api";
import { LoadFailed, showFailure, useReauth } from "../shared";

const KINDS: { value: NotifyKind; label: string; help: string }[] = [
  { value: "ntfy", label: "ntfy", help: "トピックのURL。サーバーの名前と出来事を題にして送ります" },
  { value: "uptime-kuma", label: "Uptime Kuma", help: "監視の種類「Push」のURL。動いていることを定期的に伝え、問題が起きたら知らせます" },
  { value: "json", label: "Webhook", help: "JSONをPOSTで受け取るURL" },
];

/** 選べる出来事。`problem` は、選ばなかったときにも知らせる問題。 */
const EVENTS: { value: NotifyEvent; label: string; problem?: true }[] = [
  { value: "sync_failed", label: "ライブラリの同期の失敗", problem: true },
  { value: "backup_failed", label: "バックアップの失敗", problem: true },
  { value: "check_failed", label: "自動保存の中断", problem: true },
  { value: "auth_expired", label: "取得元の接続の期限切れ", problem: true },
  { value: "disk_low", label: "空き容量の不足", problem: true },
  { value: "self_update_failed", label: "サーバーの更新の失敗", problem: true },
  { value: "server_down", label: "サーバーの起動の失敗", problem: true },
  { value: "save_failed", label: "頼まれた保存の失敗" },
  { value: "works_saved", label: "自動保存で作品を保存" },
  { value: "save_finished", label: "頼まれた保存の完了" },
  { value: "check_finished", label: "自動保存の確認の完了" },
  { value: "sync_applied", label: "ライブラリの同期の完了" },
  { value: "backup_finished", label: "バックアップの完了" },
  { value: "self_updated", label: "サーバーの更新の完了" },
  { value: "server_started", label: "サーバーの起動" },
];
const PROBLEMS = EVENTS.filter((event) => event.problem).map((event) => event.value);

const kindLabel = (kind: NotifyKind) => KINDS.find((item) => item.value === kind)?.label ?? kind;

function summary({ kind, events, heartbeatMinutes }: NotifyTarget): string {
  if (heartbeatMinutes !== null) return `${kindLabel(kind)}・${heartbeatMinutes}分ごとに動作を伝えます`;
  return `${kindLabel(kind)}・${events === null ? "問題が起きたとき" : `${events.length}種類の出来事`}`;
}

/** 送り先の追加と変更。URL は読み返せないので、変えるときだけ入れてもらう。 */
function TargetDialog({ target, opened, onClose }: { target: NotifyTarget | null; opened: boolean; onClose: () => void }) {
  const client = useQueryClient();
  const { confirmed, asking } = useReauth();
  const [kind, setKind] = useState<NotifyKind>("ntfy");
  const [url, setUrl] = useState("");
  const [chosen, setChosen] = useState<NotifyEvent[] | null>(null);
  const [minutes, setMinutes] = useState<number | string>(5);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!opened) return;
    setKind(target?.kind ?? "ntfy");
    setUrl("");
    setChosen(target?.events ?? null);
    setMinutes(target?.heartbeatMinutes ?? 5);
    setProblem(null);
  }, [opened, target]);
  const pushes = kind === "uptime-kuma";
  const wrongMinutes = pushes && !(Number(minutes) >= 1 && Number(minutes) <= 1440);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    setProblem(null);
    const change = { kind, url: url.trim() || null, events: pushes ? null : chosen, heartbeatMinutes: pushes ? Number(minutes) : null };
    try {
      const done = await confirmed(async () => { await (target ? adminApi.changeNotify(target.id, change) : adminApi.addNotify(change)); return true; });
      if (!done) return;
      notifications.show({ message: target ? "送り先を変更しました" : "送り先を追加しました。「試し送信」で届くか確認できます" });
      await client.invalidateQueries({ queryKey: ["notify"] });
      onClose();
    } catch (error) {
      setProblem(failureMessage(error));
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal opened={opened} onClose={onClose} closeOnEscape={!asking} centered title={target ? `${target.host}の変更` : "通知の送り先を追加"}>
      <form onSubmit={(event) => void save(event)}>
        <Stack gap="md">
          {!target && <SegmentedControl fullWidth aria-label="送り先の種類" value={kind} onChange={(value) => { setKind(value as NotifyKind); setProblem(null); }} data={KINDS.map(({ value, label }) => ({ value, label }))} />}
          <TextInput
            label={target ? "新しいURL" : "URL"}
            description={target ? "空のままなら、今のURLを使い続けます" : KINDS.find((item) => item.value === kind)!.help}
            type="url"
            autoComplete="off"
            spellCheck={false}
            value={url}
            error={problem}
            onChange={(event) => { setUrl(event.currentTarget.value); setProblem(null); }}
            data-autofocus
          />
          {pushes
            ? <NumberInput label="動いていることを伝える間隔" min={1} max={1440} clampBehavior="none" allowDecimal={false} suffix="分" error={wrongMinutes ? "1〜1440分で入力してください" : null} value={minutes} onChange={setMinutes} />
            : <>
              <SegmentedControl fullWidth aria-label="知らせる出来事" value={chosen ? "chosen" : "problems"} onChange={(value) => setChosen(value === "chosen" ? PROBLEMS : null)} data={[{ value: "problems", label: "問題が起きたとき" }, { value: "chosen", label: "出来事を選ぶ" }]} />
              {chosen && (
                <Checkbox.Group aria-label="知らせる出来事の一覧" value={chosen} onChange={(value) => setChosen(value as NotifyEvent[])} error={chosen.length === 0 ? "一つ以上選んでください" : null}>
                  <div className="adm-events">{EVENTS.map(({ value, label }) => <Checkbox key={value} value={value} label={label} />)}</div>
                </Checkbox.Group>
              )}
            </>}
          <Group justify="flex-end" gap={8}>
            <Button variant="default" onClick={onClose}>キャンセル</Button>
            <Button type="submit" loading={pending} disabled={(!target && !url.trim()) || (!pushes && chosen?.length === 0) || wrongMinutes}>{target ? "保存" : "追加"}</Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

/** 問題などを外のサービスへ知らせる先。 */
export function NotifyRows() {
  const client = useQueryClient();
  const { confirmed } = useReauth();
  const targets = useQuery({ queryKey: ["notify"], queryFn: adminApi.notify });
  const [opened, setOpened] = useState(false);
  const [editing, setEditing] = useState<NotifyTarget | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const refresh = () => Promise.all(["notify", "status"].map((key) => client.invalidateQueries({ queryKey: [key] })));
  const open = (target: NotifyTarget | null) => { setEditing(target); setOpened(true); };
  const test = async (target: NotifyTarget) => {
    setTesting(target.id);
    try {
      await adminApi.testNotify(target.id);
      notifications.show({ message: `${target.host}に送りました。届いたか確認してください` });
    } catch (error) {
      showFailure(error);
    } finally {
      await refresh().catch(() => undefined);
      setTesting(null);
    }
  };
  const remove = (target: NotifyTarget) => modals.openConfirmModal({
    title: "送り先を削除しますか？",
    children: <Text size="sm">{target.host}には、問題が起きても知らせなくなります。もう一度使うには、URLを入力し直してください。</Text>,
    labels: { confirm: "送り先を削除", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => { void confirmed(() => adminApi.removeNotify(target.id)).then(refresh).catch(showFailure); },
  });
  return (
    <SettingsGroup
      title="通知"
      description="バックアップの失敗や接続の期限切れを、外の通知サービスに送ります。携帯とデスクトップ版で受け取る通知は、それぞれのアプリの設定で選べます。"
      action={<Button variant="default" disabled={!targets.data} onClick={() => open(null)}>送り先を追加</Button>}
    >
      {targets.isPending ? <div className="setting-row"><Skeleton height={36} /></div>
        : !targets.data ? <div className="setting-row"><LoadFailed query={targets} /></div>
          : targets.data.length === 0 ? <SettingRow label="送り先はありません" description="追加すると、管理画面を開いていなくても問題に気づけます" />
            : targets.data.map((target) => (
              <SettingRow
                key={target.id}
                label={target.host}
                description={<>{summary(target)}{target.failed && <span className="settings-error adm-line">最後の通知を送れませんでした</span>}</>}
                control={<>
                  <Button variant="default" aria-label={`${target.host}に試し送信`} loading={testing === target.id} disabled={testing !== null} onClick={() => void test(target)}>試し送信</Button>
                  <Menu position="bottom-end" width={180}>
                    <Menu.Target><ActionIcon size={36} variant="default" aria-label={`${target.host}の操作`}><Icons.more size={IconSize.menu} /></ActionIcon></Menu.Target>
                    <Menu.Dropdown>
                      <Menu.Item leftSection={<Icons.edit size={IconSize.menu} />} onClick={() => open(target)}>変更</Menu.Item>
                      <Menu.Item color="red" leftSection={<Icons.delete size={IconSize.menu} />} onClick={() => remove(target)}>削除</Menu.Item>
                    </Menu.Dropdown>
                  </Menu>
                </>}
              />
            ))}
      <TargetDialog target={editing} opened={opened} onClose={() => setOpened(false)} />
    </SettingsGroup>
  );
}
