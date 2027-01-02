import { useState, type ReactNode } from "react";
import { Badge, Button, PasswordInput, TextInput } from "@mantine/core";
import type { UseFormReturnType } from "@mantine/form";
import { DangerButton } from "@/components/DangerButton";
import { SettingRow } from "@/components/SettingRow";
import { Icons, IconSize } from "@/lib/icons";
import { formatNumber } from "@/lib/format";
import { getProvider } from "@/lib/providers";
import type { ConnectedAccount, ConnectionStatus } from "@/services/authApi";
import { SettingsGroup, SettingsHead } from "./SettingsParts";
import { ProviderGlyph } from "@shared/ui/ProviderMark";

export type ConnectionSource = "pixiv" | "fanbox";
export type ConnectionInput =
  | { source: ConnectionSource; mode: "web" | "clear" }
  | { source: ConnectionSource; mode: "activate" | "disconnect"; key: string }
  | { source: "pixiv"; mode: "manual"; values: { token: string } }
  | { source: "fanbox"; mode: "manual"; values: { session: string; userAgent: string } };

export type PixivForm = UseFormReturnType<{ token: string }, { token: string }, any>;
export type FanboxForm = UseFormReturnType<{ session: string; userAgent: string }, { session: string; userAgent: string }, any>;

const SOURCES = ["pixiv", "fanbox"] as const;

interface ConnectionsSectionProps {
  auth: ConnectionStatus;
  disabled: boolean;
  opening?: ConnectionSource;
  pixivForm: PixivForm;
  fanboxForm: FanboxForm;
  change: (input: ConnectionInput) => void;
  disconnect: (source: ConnectionSource, account: ConnectedAccount, others: number) => void;
  clear: (source: ConnectionSource) => void;
}

/** 題の下の一行。読み取れない物があればそれを先に言う。 */
function connectionSummary(auth: ConnectionStatus): { tone: "ok" | "warn" | "bad"; status: string; sub?: string } {
  const label = (source: ConnectionSource) => getProvider(source).label;
  const unreadable = SOURCES.filter((source) => auth.unreadable?.includes(source));
  if (unreadable.length) return { tone: "bad", status: `${unreadable.map(label).join("と")}の接続を読み取れません`, sub: "接続一覧を削除して、登録し直してください" };
  const connected = SOURCES.filter((source) => auth[source]);
  const missing = SOURCES.filter((source) => !auth[source]);
  if (!connected.length) return { tone: "warn", status: "接続しているアカウントがありません", sub: "作品を保存するには接続が必要です" };
  return { tone: "ok", status: `${connected.map(label).join("と")}に接続しています`, sub: missing.length ? `${missing.map(label).join("と")}は未接続です` : undefined };
}

export function ConnectionsSection({ auth, disabled, opening, pixivForm, fanboxForm, change, disconnect, clear }: ConnectionsSectionProps) {
  return <>
    <SettingsHead title="アカウント" {...connectionSummary(auth)} />
    <p className="settings-lead">作品の保存と、新作・改稿の確認に使います。取得元ごとに何人分でも登録でき、使うのはそのうち一つです。</p>
    {SOURCES.map((source) => <ConnectionGroup
      key={source}
      source={source}
      auth={auth}
      disabled={disabled}
      loading={opening === source}
      onWeb={() => change({ source, mode: "web" })}
      onActivate={(account) => change({ source, mode: "activate", key: account.key })}
      onDisconnect={(account, others) => disconnect(source, account, others)}
      onClear={() => clear(source)}
      manual={source === "pixiv"
        ? <PixivManual form={pixivForm} disabled={disabled} submit={(values) => change({ source: "pixiv", mode: "manual", values })} />
        : <FanboxManual form={fanboxForm} disabled={disabled} submit={(values) => change({ source: "fanbox", mode: "manual", values })} />}
    />)}
    <div className="settings-footnotes">
      <p>「保存」の画面で開くページのログインは、ここの接続とは別です。ログアウトしても、ここの接続は残ります。</p>
      <p>接続の情報は、この端末に保存します。送る相手は、それぞれの取得元と、自動保存に使うと決めたときの自分のサーバーだけです。</p>
    </div>
  </>;
}

function ConnectionGroup({ source, auth, disabled, loading, onWeb, onActivate, onDisconnect, onClear, manual }: {
  source: ConnectionSource;
  auth: ConnectionStatus;
  disabled: boolean;
  loading: boolean;
  onWeb: () => void;
  onActivate: (account: ConnectedAccount) => void;
  onDisconnect: (account: ConnectedAccount, others: number) => void;
  onClear: () => void;
  manual: ReactNode;
}) {
  const provider = getProvider(source);
  const user = auth[source];
  const accounts = auth.accounts?.[source] ?? [];
  const unreadable = auth.unreadable?.includes(source);
  const icon = <ProviderGlyph provider={provider.id} />;
  const label = unreadable
    ? "接続を読み取れませんでした"
    : accounts.length ? `${formatNumber(accounts.length)}個のアカウントを登録しています` : user ? user.name : "まだ接続していません";
  if (unreadable) return <SettingsGroup title={provider.label}>
    <SettingRow
      icon={icon}
      label={label}
      description="保存された接続を読み取れませんでした。一覧を削除してから登録し直してください"
      control={<DangerButton disabled={disabled} onClick={onClear}>接続一覧を削除</DangerButton>}
    />
  </SettingsGroup>;
  const needsWeb = source === "pixiv" && Boolean(auth.pixiv) && !auth.pixiv?.webSession;
  return <SettingsGroup title={provider.label}>
    <SettingRow
      icon={icon}
      label={label}
      description={needsWeb ? "一覧を使った高速確認には、ブラウザでの再接続が必要です" : accounts.length ? "同じアカウントで接続し直すと、登録を置き換えます" : undefined}
      control={user
        ? <Button variant="default" disabled={disabled} loading={loading} leftSection={<Icons.add size={IconSize.menu} />} onClick={onWeb}>アカウントを追加</Button>
        : <Button disabled={disabled} loading={loading} leftSection={<Icons.credentials size={IconSize.menu} />} onClick={onWeb}>ブラウザで接続</Button>}
    />
    {accounts.map((account) => <SettingRow
      key={account.key}
      icon={<Icons.person size={IconSize.menu} />}
      label={account.name || "名前の無いアカウント"}
      control={<>
        {/* 印と「切り替える」の幅を揃える。違うと、切り替えるたびに解除のボタンが左右に動く。 */}
        <span className="settings-account-use">{account.active
          ? <Badge color="green" variant="light">使用中</Badge>
          : <Button variant="default" size="xs" disabled={disabled} aria-label={`${account.name}に切り替える`} onClick={() => onActivate(account)}>切り替える</Button>}</span>
        <DangerButton size="xs" disabled={disabled} aria-label={`${account.name}の接続を解除`} onClick={() => onDisconnect(account, accounts.length - 1)}>解除</DangerButton>
      </>}
    />)}
    <ManualRow title={source === "pixiv" ? "リフレッシュトークンで接続" : "FANBOXSESSIDで接続"}>{manual}</ManualRow>
  </SettingsGroup>;
}

/** 手で入れる欄は、ブラウザで接続できない人だけが使う。開くまでは一行に収める。 */
function ManualRow({ title, children }: { title: string; children: ReactNode }) {
  const [opened, setOpened] = useState(false);
  return <SettingRow
    icon={null}
    label={title}
    description="ブラウザで接続できないときに使います"
    control={<Button variant="default" size="xs" aria-expanded={opened} aria-label={opened ? `${title}の欄を閉じる` : `${title}の欄を開く`} onClick={() => setOpened(!opened)}>{opened ? "閉じる" : "入力する"}</Button>}
  >{opened && <div className="settings-manual">{children}</div>}</SettingRow>;
}

function PixivManual({ form, disabled, submit }: { form: PixivForm; disabled: boolean; submit: (values: { token: string }) => void }) {
  return <form onSubmit={form.onSubmit(submit)}>
    <PasswordInput disabled={disabled} label="リフレッシュトークン" description="接続できるか確認してから保存します" placeholder="貼り付け" {...form.getInputProps("token")} />
    <div className="settings-manual__actions"><Button type="submit" disabled={disabled}>確認して保存</Button></div>
  </form>;
}

function FanboxManual({ form, disabled, submit }: { form: FanboxForm; disabled: boolean; submit: (values: { session: string; userAgent: string }) => void }) {
  return <form onSubmit={form.onSubmit(submit)}>
    <PasswordInput disabled={disabled} label="FANBOXSESSID" description="接続できるか確認してから保存します" placeholder="貼り付け" {...form.getInputProps("session")} />
    <TextInput mt="sm" disabled={disabled} label="User-Agent" description="FANBOXにログインしたブラウザと同じ値にします" {...form.getInputProps("userAgent")} />
    <div className="settings-manual__actions"><Button type="submit" disabled={disabled}>確認して保存</Button></div>
  </form>;
}
