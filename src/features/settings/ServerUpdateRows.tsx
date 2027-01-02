import { Switch } from "@mantine/core";
import { ServerSourceRows } from "@/components/ServerSourceRows";
import { ServerUpdatePlan } from "@/components/ServerUpdatePlan";
import { SettingRow } from "@/components/SettingRow";
import { planOf, type ServerUpdates } from "@/lib/serverUpdates";
import { serverRunRemoteUpdates, serverSetRemoteCredentials, serverSetRemoteUpdates } from "@/services/serverApi";

interface Props {
  updates: ServerUpdates;
  disabled: boolean;
  active: string | null;
  perform: (action: () => Promise<void>, name?: string) => Promise<void>;
}

/** 取得元ごとの自動保存。接続はこの PC の物を渡す。 */
export function ServerUpdateRows({ updates, disabled, active, perform }: Props) {
  return <ServerSourceRows
    updates={updates}
    disabled={disabled}
    active={active}
    where={{ share: "この PC で使っている接続を渡すと、サーバーが確認できます", renew: "この PC で接続し直してから、もう一度渡してください" }}
    removeNote="この PC の接続はそのまま残ります。"
    onShare={(source) => void perform(() => serverSetRemoteCredentials(source, true), `credentials-${source}`)}
    onRun={(source) => void perform(() => serverRunRemoteUpdates(source), `run-${source}`)}
    onRemove={(source) => void perform(() => serverSetRemoteCredentials(source, false))}
  />;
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
    {updates.available && <ServerUpdatePlan updates={updates} disabled={disabled} onChange={(settings) => perform(() => serverSetRemoteUpdates(settings))} />}
  </>;
}
