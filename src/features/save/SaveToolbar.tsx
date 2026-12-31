import type { FormEvent } from "react";
import { ActionIcon, Button, Menu, SegmentedControl, Text, TextInput, Tooltip } from "@mantine/core";
import type { LucideIcon } from "@/lib/icons";
import { Icons, IconSize } from "@/lib/icons";
import { getProvider } from "@/lib/providers";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { SAVE_SOURCE_ORDER } from "./saveSources";
import type { SaveSource } from "./saveDraft";

/** 取得元の切り替え・ページの移動・接続の状態を一列で置く。 */
export function SaveToolbar({ source, onSource, pageControls, onBack, onForward, onReload, onHome, history, onVisit, address, onAddress, onAddressFocus, onPaste, detached, onDetach, onReturn, connected, onConnection }: {
  source: SaveSource;
  onSource: (source: string) => void;
  /** 埋め込みのページを操作できるか。別のウィンドウで開いている間は押せない。 */
  pageControls: boolean;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onHome: () => void;
  history: string[];
  onVisit: (url: string) => void;
  address: string;
  onAddress: (value: string) => void;
  onAddressFocus: (focused: boolean) => void;
  onPaste: () => void;
  detached: boolean;
  onDetach: () => void;
  onReturn: () => void;
  /** 取得用の接続。調べている間は `null`。 */
  connected: boolean | null;
  onConnection: () => void;
}) {
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onVisit(address);
  };
  return (
    <div className="save-toolbar">
      <SegmentedControl
        aria-label="保存元サービス"
        value={source}
        onChange={onSource}
        data={SAVE_SOURCE_ORDER.map((value) => ({
          value,
          label: <span className="save-toolbar__source"><ProviderMark provider={value} compact /><span>{getProvider(value).label}</span></span>,
        }))}
      />
      <div className="save-toolbar__nav">
        <PageButton label="戻る" name="ブラウザで戻る" icon={Icons.back} disabled={!pageControls} onClick={onBack} />
        <PageButton label="進む" name="ブラウザで進む" icon={Icons.forward} disabled={!pageControls} onClick={onForward} />
        <PageButton label="再読み込み" name="ページを再読み込み" icon={Icons.retry} disabled={!pageControls} onClick={onReload} />
        <PageButton label="ホーム" name="サービスのホームを開く" icon={Icons.home} onClick={onHome} />
        {/* 開いたページが増えても、右のアドレス欄の幅を変えない。 */}
        <Menu position="bottom-start" width={420} withinPortal disabled={history.length < 2}>
          <Menu.Target>
            <Tooltip label="今回開いたページ">
              <ActionIcon variant="subtle" color="gray" aria-label="今回開いたページ" disabled={history.length < 2}>
                <Icons.versionHistory size={IconSize.action} />
              </ActionIcon>
            </Tooltip>
          </Menu.Target>
          <Menu.Dropdown>
            <Menu.Label>今回開いたページ</Menu.Label>
            {history.map((url) => (
              <Menu.Item key={url} onClick={() => onVisit(url)}>
                <Text size="xs" className="line-clamp-1">{url}</Text>
              </Menu.Item>
            ))}
          </Menu.Dropdown>
        </Menu>
      </div>
      <form className="save-toolbar__address" onSubmit={submit}>
        <TextInput
          value={address}
          onChange={(event) => onAddress(event.currentTarget.value)}
          onFocus={() => onAddressFocus(true)}
          onBlur={() => onAddressFocus(false)}
          leftSection={<Icons.secureConnection size={IconSize.inline} />}
          rightSection={
            <span className="save-toolbar__address-actions">
              <Tooltip label="クリップボードのURLを開く">
                <ActionIcon type="button" variant="subtle" color="gray" size="sm" aria-label="クリップボードのURLを開く" onClick={onPaste}>
                  <Icons.paste size={IconSize.menu} />
                </ActionIcon>
              </Tooltip>
              <ActionIcon type="submit" variant="subtle" color="gray" size="sm" aria-label="URLを開く">
                <Icons.forward size={IconSize.menu} />
              </ActionIcon>
            </span>
          }
          rightSectionWidth={62}
          size="sm"
          aria-label="ブラウザのアドレス"
        />
      </form>
      {detached
        ? <PageButton label="アプリ内の表示に戻す" name="アプリ内の表示に戻す" icon={Icons.minimize} active onClick={onReturn} />
        : <PageButton label="大きいウィンドウで開く（Ctrl+Sで候補を取得）" name="大きいウィンドウで開く" icon={Icons.maximize} onClick={onDetach} />}
      {/* ページのログインと、保存に使う接続は別のもの。どちらの話かを名前で言う。 */}
      <Button
        className="save-toolbar__connection"
        data-connected={connected ?? undefined}
        variant="default"
        size="xs"
        leftSection={<span className="status-dot" />}
        onClick={onConnection}
      >
        {connected === null ? "取得用の接続" : connected ? "取得用：接続済み" : "取得用：未接続"}
      </Button>
    </div>
  );
}

function PageButton({ label, name, icon: Icon, disabled, active, onClick }: {
  label: string;
  name: string;
  icon: LucideIcon;
  disabled?: boolean;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip label={label}>
      <ActionIcon variant={active ? "light" : "subtle"} color={active ? "piep" : "gray"} aria-label={name} disabled={disabled} onClick={onClick}>
        <Icon size={IconSize.action} />
      </ActionIcon>
    </Tooltip>
  );
}
