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
  paused: "途中で止めました。残りは次の予定で確かめます",
  auth_required: "接続の期限が切れています。この PC で接続し直してから、もう一度渡してください",
  failed: "完了できませんでした",
  canceled: "中止しました",
  completed: "完了",
};

type LastRun = NonNullable<RemoteServerUpdates["lastRun"]>;

/** 取得元ひとつの前回の結果。確かめたことだけを書く。 */
function runText({ status, processed, totals, saved, errors, held }: LastRun["runs"][number]): string {
  if (!status) return "確認した記録がありません";
  const counts = `${formatNumber(processed)} / ${formatNumber(totals)} 件を確認・保存 ${formatNumber(saved)} 件`;
  const waiting = held > 0 ? `・保留 ${formatNumber(held)} 件` : "";
  const failed = errors > 0 ? `・失敗 ${formatNumber(errors)} 件` : "";
  return `${STATUS[status] ?? status}（${counts}${waiting}${failed}）`;
}

function dayText(day: string): string {
  const [, month, date] = day.split("-").map(Number);
  return `${month}月${date}日`;
}

function LastRunFacts({ last }: { last: RemoteServerUpdates["lastRun"] }) {
  if (!last) return <Text size="sm" mt="md" c="dimmed">まだ確認していません</Text>;
  return (
    <Stack gap={4} mt="md" role="group" aria-label="前回の確認">
      <Text size="sm" fw={650}>前回の確認（{dayText(last.day)}）</Text>
      {last.runs.length === 0 && <Text size="sm">渡している接続が無いため、確認していません</Text>}
      {last.runs.map((run) => (
        <Text key={run.source} size="sm">
          {SOURCES.find(({ key }) => key === run.source)?.label ?? run.source}<Text span size="sm" c="dimmed">・{runText(run)}</Text>
        </Text>
      ))}
    </Stack>
  );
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
      {updates.nextDay && <Text size="sm" mt="md"><Text span size="sm" fw={650}>次回の予定</Text>・{dayText(updates.nextDay)} {updates.time} から</Text>}
      <LastRunFacts last={updates.lastRun} />
    </section>
  );
}
