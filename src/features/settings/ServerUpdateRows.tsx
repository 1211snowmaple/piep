import { ActionIcon, Button, Menu, Switch, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { DANGER_CONFIRM } from "@/components/DangerButton";
import { ServerUpdatePlan } from "@/components/ServerUpdatePlan";
import { SettingRow } from "@/components/SettingRow";
import { Icons, IconSize } from "@/lib/icons";
import { getProvider } from "@/lib/providers";
import { dayTime } from "@/lib/serverFormat";
import { checkResult, latestCheck, nextCheck, nextLabel, planOf, SERVER_UPDATE_SOURCES, type ServerUpdates } from "@/lib/serverUpdates";
import { serverRunRemoteUpdates, serverSetRemoteCredentials, serverSetRemoteUpdates } from "@/services/serverApi";

interface Props {
  updates: ServerUpdates;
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
  return SERVER_UPDATE_SOURCES.map(({ key, label }) => {
    const provider = getProvider(key);
    const source = updates.sources.find((item) => item.source === key);
    const connected = source?.connected ?? false;
    const last = source ? latestCheck(source) : null;
    const expired = source?.expired ?? false;
    const renewed = !expired && last?.status === "auth_required";
    const share = () => void perform(() => serverSetRemoteCredentials(key, true), `credentials-${key}`);
    return <SettingRow
      key={key}
      icon={<span style={{ color: provider.color }}>{provider.icon}</span>}
      label={`${label}の自動保存`}
      description={<span className={expired || (connected && last?.status === "failed") ? "settings-error" : undefined}>{!connected
        ? "この PC で使っている接続を渡すと、サーバーが確認できます"
        : !last ? "まだ確認していません"
          : expired ? "接続の期限が切れています。この PC で接続し直してから、もう一度渡してください"
            : renewed ? "接続を渡し直しました。次の予定で確認します"
              : `${dayTime(new Date(last.startedAt))} ${checkResult(last)}`}</span>}
      aside={source && connected ? nextLabel(nextCheck(source)) ?? undefined : undefined}
      control={<>
        {!connected || expired
          ? <Button variant="default" aria-label={`${label} の接続を${connected ? "渡し直す" : "渡す"}`} disabled={disabled} loading={active === `credentials-${key}`} onClick={share}>{connected ? "渡し直す" : "接続を渡す"}</Button>
          : <Button variant="default" aria-label={`${label} の新作を今すぐ確認して保存`} disabled={disabled || updates.checking || !updates.available} loading={active === `run-${key}`} onClick={() => void perform(() => serverRunRemoteUpdates(key), `run-${key}`)}>今すぐ実行</Button>}
        {connected && <Menu position="bottom-end" width={220}>
          <Menu.Target><ActionIcon size={36} variant="default" aria-label={`${label} の接続の操作`} disabled={disabled}><Icons.more size={IconSize.menu} /></ActionIcon></Menu.Target>
          <Menu.Dropdown>
            {!expired && <Menu.Item onClick={share}>接続を渡し直す</Menu.Item>}
            <Menu.Item color="red" onClick={() => confirmRemove(key, label)}>接続を削除</Menu.Item>
          </Menu.Dropdown>
        </Menu>}
      </>}
    />;
  });
}

export function ServerUpdatesSwitch({ updates, disabled, perform }: Omit<Props, "active">) {
  return <>
    <SettingRow
      label="サーバーで作品を自動保存する"
      descriptionId="server-updates"
      description={updates.available
        ? "監視している作品・作者・シリーズの新作と改稿を、決めた間隔で確認して保存します"
        : "ライブラリを同期すると使えます"}
      control={<Switch
        aria-label="サーバーで作品を自動保存する"
        aria-describedby="server-updates"
        checked={updates.enabled}
        disabled={disabled || !updates.available}
        onChange={(event) => { const enabled = event.currentTarget.checked; void perform(() => serverSetRemoteUpdates({ ...planOf(updates), enabled })); }}
      />}
    />
    {updates.available && <ServerUpdatePlan updates={updates} disabled={disabled} onChange={(settings) => void perform(() => serverSetRemoteUpdates(settings))} />}
  </>;
}
