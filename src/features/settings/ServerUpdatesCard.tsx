import { Button, Group, Stack, Switch, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { formatNumber } from "@/lib/format";
import { serverSetRemoteCredentials, serverSetRemoteUpdates, type RemoteServerUpdates } from "@/services/serverApi";

const SOURCES = [
  { key: "pixiv", label: "pixiv" },
  { key: "fanbox", label: "FANBOX" },
] as const;

const STATUS: Record<string, string> = {
  queued: "開始を待っています",
  running: "確認しています",
  paused: "途中で止まっています",
  auth_required: "接続の期限が切れています。この PC で接続し直してから、もう一度渡してください",
  failed: "完了できませんでした",
  canceled: "中止しました",
  completed: "完了",
};

/** 前回の結果。確かめたことだけを書く。 */
export function lastRunText(updates: RemoteServerUpdates): string {
  const last = updates.lastRun;
  if (!last) return "まだ行っていません";
  const [, month, day] = last.day.split("-").map(Number);
  const date = `${month}月${day}日`;
  if (!last.status) return `${date}・記録がありません`;
  const counts = `${formatNumber(last.processed)} / ${formatNumber(last.totals)} 件を確認・保存 ${formatNumber(last.saved)} 件`;
  const errors = last.errors > 0 ? `・失敗 ${formatNumber(last.errors)} 件` : "";
  return `${date}・${STATUS[last.status] ?? last.status}（${counts}${errors}）`;
}

interface Props {
  updates: RemoteServerUpdates;
  disabled: boolean;
  active: string | null;
  perform: (action: () => Promise<void>, name?: string) => Promise<void>;
}

export function ServerUpdatesCard({ updates, disabled, active, perform }: Props) {
  const confirmRemove = (source: string, label: string) => modals.openConfirmModal({
    title: `サーバーから ${label} の接続を消しますか？`,
    children: <Text size="sm">サーバーは {label} の作品を確認できなくなります。この PC の接続はそのまま残ります。</Text>,
    labels: { confirm: "消す", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => void perform(() => serverSetRemoteCredentials(source, false)),
  });
  return (
    <section className="sv-card sv-status" aria-label="作品の定期保存">
      <Switch
        label="サーバーで作品を自動保存する"
        description={updates.available
          ? `毎日 ${updates.time} から 30 分以内に始め、監視している作品・作者・シリーズの更新を確認して保存します`
          : "ライブラリを送ると使えます"}
        checked={updates.enabled}
        disabled={disabled || !updates.available}
        onChange={(event) => {
          const enabled = event.currentTarget.checked;
          void perform(() => serverSetRemoteUpdates(enabled, updates.time));
        }}
      />
      <Stack gap="xs" mt="md" role="group" aria-label="サーバーに渡す接続">
        <Text size="sm" fw={650}>サーバーに渡す接続</Text>
        <Text size="sm" c="dimmed">この PC で今使っている接続を渡します。ライブラリの送信では渡しません。</Text>
        {SOURCES.map(({ key, label }) => {
          const held = updates.credentials.includes(key);
          return (
            <Group key={key} justify="space-between" wrap="nowrap">
              <Text size="sm">{label}<Text span size="sm" c="dimmed">・{held ? "渡しています" : "渡していません"}</Text></Text>
              <Group gap={8} wrap="nowrap">
                <Button
                  size="compact-xs"
                  variant="default"
                  aria-label={`${label} の接続を${held ? "渡し直す" : "渡す"}`}
                  disabled={disabled}
                  loading={active === `credentials-${key}`}
                  onClick={() => void perform(() => serverSetRemoteCredentials(key, true), `credentials-${key}`)}
                >
                  {held ? "渡し直す" : "渡す"}
                </Button>
                {held && <DangerButton size="compact-xs" aria-label={`${label} の接続を消す`} disabled={disabled} onClick={() => confirmRemove(key, label)}>消す</DangerButton>}
              </Group>
            </Group>
          );
        })}
      </Stack>
      <Text size="sm" mt="md"><Text span size="sm" c="dimmed">前回：</Text>{lastRunText(updates)}</Text>
    </section>
  );
}
