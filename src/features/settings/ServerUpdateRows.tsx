import { Button, Switch, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { SettingRow } from "@/components/SettingRow";
import { formatNumber } from "@/lib/format";
import { getProvider } from "@/lib/providers";
import { serverSetRemoteCredentials, serverSetRemoteUpdates, type RemoteServerUpdates } from "@/services/serverApi";

const SOURCES = [
  { key: "pixiv", label: "pixiv" },
  { key: "fanbox", label: "FANBOX" },
] as const;

const STATUS: Record<string, string> = {
  queued: "開始を待っています",
  running: "確認しています",
  paused: "途中で止まりました。残りは次回に確認します",
  auth_required: "接続の期限が切れています。この PC で接続し直してから、もう一度渡してください",
  failed: "完了できませんでした",
  canceled: "中止しました",
  completed: "完了",
};

type LastRun = NonNullable<RemoteServerUpdates["lastRun"]>;

/** 取得元ひとつの前回の結果。確かめたことだけを書く。 */
function runText({ status, processed, totals, saved, errors, held }: LastRun["runs"][number]): string {
  if (!status) return "確認した記録がありません";
  // 一件も確かめられなかったときの「0 件」は、次にすることの邪魔になる。
  if (processed === 0 && errors === 0 && status === "auth_required") return STATUS[status];
  const counts = `${formatNumber(processed)} / ${formatNumber(totals)} 件を確認・${formatNumber(saved)} 件を保存`;
  const waiting = held > 0 ? `・保留 ${formatNumber(held)} 件` : "";
  const failed = errors > 0 ? `・失敗 ${formatNumber(errors)} 件` : "";
  return `${STATUS[status] ?? status}（${counts}${waiting}${failed}）`;
}

function dayText(day: string): string {
  const [, month, date] = day.split("-").map(Number);
  return `${month}月${date}日`;
}

interface Props {
  updates: RemoteServerUpdates;
  disabled: boolean;
  active: string | null;
  perform: (action: () => Promise<void>, name?: string) => Promise<void>;
}

/** 取得元ごとの自動保存。前回の結果と、サーバーに渡している接続を一行で扱う。 */
export function ServerUpdateRows({ updates, disabled, active, perform }: Props) {
  const confirmRemove = (source: string, label: string) => modals.openConfirmModal({
    title: `サーバーから ${label} の接続を削除しますか？`,
    children: <Text size="sm">サーバーは {label} の作品を確認できなくなります。この PC の接続はそのまま残ります。</Text>,
    labels: { confirm: "接続を削除", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => void perform(() => serverSetRemoteCredentials(source, false)),
  });
  return SOURCES.map(({ key, label }) => {
    const held = updates.credentials.includes(key);
    const provider = getProvider(key);
    const run = updates.lastRun?.runs.find((item) => item.source === key);
    const failed = run?.status === "auth_required" || run?.status === "failed";
    return <SettingRow
      key={key}
      icon={<span style={{ color: provider.color }}>{provider.icon}</span>}
      label={`${label}の自動保存`}
      description={<span className={failed ? "settings-error" : undefined}>{run && updates.lastRun
        ? `${dayText(updates.lastRun.day)}：${runText(run)}`
        : held ? "まだ確認していません" : "この PC で使っている接続を渡すと、サーバーが確認できます"}</span>}
      aside={held && updates.nextDay ? `次回 ${dayText(updates.nextDay)} ${updates.time}ごろ` : undefined}
      control={<>
        <Button
          variant="default"
          aria-label={`${label} の接続を${held ? "渡し直す" : "渡す"}`}
          disabled={disabled}
          loading={active === `credentials-${key}`}
          onClick={() => void perform(() => serverSetRemoteCredentials(key, true), `credentials-${key}`)}
        >{held ? "渡し直す" : "接続を渡す"}</Button>
        {held && <DangerButton aria-label={`${label} の接続を削除`} disabled={disabled} onClick={() => confirmRemove(key, label)}>削除</DangerButton>}
      </>}
    />;
  });
}

export function ServerUpdatesSwitch({ updates, disabled, perform }: Omit<Props, "active">) {
  return <SettingRow
    label="サーバーで作品を自動保存する"
    descriptionId="server-updates"
    description={updates.available
      ? `毎日 ${updates.time} から30分以内に始め、監視している作品・作者・シリーズの新作と改稿を確認して保存します`
      : "ライブラリを同期すると使えます"}
    control={<Switch
      aria-label="サーバーで作品を自動保存する"
      aria-describedby="server-updates"
      checked={updates.enabled}
      disabled={disabled || !updates.available}
      onChange={(event) => { const enabled = event.currentTarget.checked; void perform(() => serverSetRemoteUpdates(enabled, updates.time)); }}
    />}
  />;
}
