import { ActionIcon, Button, Menu, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { DANGER_CONFIRM } from "@/components/DangerButton";
import { SettingRow } from "@/components/SettingRow";
import { Icons, IconSize } from "@/lib/icons";
import { getProvider } from "@/lib/providers";
import { nextCheck, nextLabel, SERVER_UPDATE_SOURCES, sourceState, type ServerUpdates, type ServerUpdateSourceKey } from "@/lib/serverUpdates";
import { ProviderGlyph } from "@shared/ui/ProviderMark";

/**
 * 取得元ごとの自動保存。前回の結果と、サーバーが預かっている接続を一行で扱う。
 *
 * デスクトップ版の設定と管理画面で同じ物を使う。接続を渡せるのは、接続を持っているデスクトップ版だけ。
 */
export function ServerSourceRows({ updates, disabled, active, where, removeNote, onShare, onRun, onRemove }: {
  updates: ServerUpdates;
  disabled: boolean;
  /** 進めている操作。`run-pixiv`・`credentials-pixiv` の形。 */
  active: string | null;
  /** 接続が無いときと、期限が切れたときの案内。 */
  where: { share: string; renew: string };
  /** 接続を削除する前に言うこと。作品を確認できなくなることは、どこでも言う。 */
  removeNote: string;
  onShare?: (source: ServerUpdateSourceKey) => void;
  onRun: (source: ServerUpdateSourceKey) => void;
  onRemove: (source: ServerUpdateSourceKey) => void;
}) {
  const confirmRemove = (source: ServerUpdateSourceKey, label: string) => modals.openConfirmModal({
    title: `サーバーから ${label} の接続を削除しますか？`,
    children: <Text size="sm">サーバーは {label} の作品を確認できなくなります。{removeNote}</Text>,
    labels: { confirm: "接続を削除", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => onRemove(source),
  });
  return SERVER_UPDATE_SOURCES.map(({ key, label }) => {
    const provider = getProvider(key);
    const source = updates.sources.find((item) => item.source === key);
    const connected = source?.connected ?? false;
    const expired = source?.expired ?? false;
    const state = sourceState(source, where);
    return <SettingRow
      key={key}
      icon={<ProviderGlyph provider={provider.id} />}
      label={`${label}の自動保存`}
      description={<span className={state.bad ? "settings-error" : undefined}>{state.text}</span>}
      aside={source && connected ? nextLabel(nextCheck(source)) ?? undefined : undefined}
      control={(connected || onShare) && <>
        {(!connected || expired) && onShare && <Button variant="default" aria-label={`${label} の接続を${connected ? "送り直す" : "送る"}`} disabled={disabled} loading={active === `credentials-${key}`} onClick={() => onShare(key)}>{connected ? "送り直す" : "接続を送る"}</Button>}
        {connected && !expired && <Button variant="default" aria-label={`${label} の新作を今すぐ確認して保存`} disabled={disabled || updates.checking || !updates.available} loading={active === `run-${key}`} onClick={() => onRun(key)}>今すぐ実行</Button>}
        {connected && <Menu position="bottom-end" width={220}>
          <Menu.Target><ActionIcon size={36} variant="default" aria-label={`${label} の接続の操作`} disabled={disabled}><Icons.more size={IconSize.menu} /></ActionIcon></Menu.Target>
          <Menu.Dropdown>
            {!expired && onShare && <Menu.Item onClick={() => onShare(key)}>接続を送り直す</Menu.Item>}
            <Menu.Item color="red" onClick={() => confirmRemove(key, label)}>接続を削除</Menu.Item>
          </Menu.Dropdown>
        </Menu>}
      </>}
    />;
  });
}
