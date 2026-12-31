import { useEffect, type ReactNode } from "react";
import { Button, Group, Title } from "@mantine/core";
import { BetaBadge } from "@/components/BetaBadge";
import { PageStatus } from "@/components/PageStatus";
import { SettingRows } from "@/components/SettingRow";
import { Icons, IconSize } from "@/lib/icons";
import { registerUnsavedGuard } from "@/lib/unsavedGuard";

type StatusTone = "ok" | "warn" | "bad" | "info" | "plain";

const STATUS_ICONS = { ok: Icons.confirm, warn: Icons.warning, bad: Icons.notice, info: Icons.info } as const;

/**
 * 設定の節の頭。題のすぐ下に、いまの状態を一行で言う。
 *
 * 状態が変わっても下の行が動かないよう、文が無い間も一行分の場所を取る。知らせの箱は
 * 出たり消えたりして中身を押し下げるので、節の全体に関わる状態はここにだけ出す。
 */
export function SettingsHead({ title, beta = false, status, sub, tone = "plain", icon, actions }: {
  title: string;
  beta?: boolean;
  status: ReactNode;
  sub?: ReactNode;
  tone?: StatusTone;
  /** 動いている間の印など、`tone` で決まる物と違う印を出すとき。 */
  icon?: ReactNode;
  /** 題の右に置く操作。節の全体に効く物だけ。 */
  actions?: ReactNode;
}) {
  const Icon = tone === "plain" ? null : STATUS_ICONS[tone];
  return <header className="settings-head">
    <div className="settings-head__title">
      <Group gap="xs" wrap="nowrap" miw={0}><Title order={1}>{title}</Title>{beta && <BetaBadge size="sm" />}</Group>
      {actions && <div className="settings-head__actions">{actions}</div>}
    </div>
    <PageStatus
      tone={tone === "ok" || tone === "warn" || tone === "bad" ? tone : undefined}
      icon={icon ?? (Icon && <Icon size={IconSize.menu} />)}
      title={status}
      sub={sub}
    />
  </header>;
}

/** 見出し一つと、その下の行。`note` は見出しの横、`description` は見出しの下に置く。 */
export function SettingsGroup({ title, note, description, action, bare = false, children }: {
  title: string;
  note?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  /** 行の枠を付けない（数や短い一覧のように、触る物が無いとき）。 */
  bare?: boolean;
  children: ReactNode;
}) {
  return <section className="settings-group" aria-label={title}>
    <div className="settings-group__head">
      <Title order={2}>{title}</Title>
      {note && <span className="settings-group__note">{note}</span>}
      {action && <div className="settings-group__action">{action}</div>}
    </div>
    {description && <p className="settings-group__description">{description}</p>}
    {bare ? children : <SettingRows>{children}</SettingRows>}
  </section>;
}

/** 名前と値だけの短い一覧。二列に並べる。 */
export function SettingsFacts({ items }: { items: { label: string; value: ReactNode }[] }) {
  return <dl className="settings-facts">
    {items.map((item) => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}
  </dl>;
}

/**
 * まとめて保存する節の、画面の下に貼り付く帯。
 *
 * 変えていない間も同じ高さで出しておく。直した途端に現れると、いちばん下の行に重なる。
 */
export function SettingsSaveBar({ dirty, problem, saving, disabled = false, onDiscard, onSave, message, children }: {
  dirty: boolean;
  /** 保存できない理由。押せないボタンの横で、変更の有無の代わりに言う。 */
  problem?: string | null;
  saving: boolean;
  disabled?: boolean;
  onDiscard: () => void;
  onSave: () => void;
  /** 変えていない間の文。 */
  message?: ReactNode;
  /** 「変更を破棄」の左に置く操作。 */
  children?: ReactNode;
}) {
  return <div className="settings-save-bar">
    <span className="settings-save-bar__copy" role="status" data-tone={dirty && problem ? "bad" : undefined}>
      {dirty ? problem ?? "保存していない変更があります" : message ?? "変更はありません"}
    </span>
    <div className="settings-save-bar__actions">
      {children}
      <Button variant="default" disabled={!dirty || saving} onClick={onDiscard}>変更を破棄</Button>
      <Button disabled={disabled || !dirty || Boolean(problem)} loading={saving} title={problem ?? undefined} onClick={onSave}>保存</Button>
    </div>
  </div>;
}

/** 保存していない変更があるまま離れようとしたら、先に尋ねる。 */
export function useUnsavedSettings(dirty: boolean) {
  useEffect(() => dirty ? registerUnsavedGuard(() => true) : undefined, [dirty]);
}
