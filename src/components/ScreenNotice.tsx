import type { ReactNode } from "react";
import { Button, Text } from "@mantine/core";
import { Icons, IconSize, type LucideIcon } from "@/lib/icons";

/** 中身の上に出す、一行の知らせ。何が起きているかを左に、次にできる操作を右に置く。 */
export function ScreenNotice({ tone = "info", icon, title, children, actions }: {
  tone?: "info" | "warning";
  icon?: LucideIcon;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  const Icon = icon ?? (tone === "warning" ? Icons.warning : Icons.help);
  return (
    <div className="screen-notice" data-tone={tone}>
      <Icon size={IconSize.action} className="screen-notice__icon" aria-hidden />
      <Text size="sm" className="screen-notice__copy" role="status"><b>{title}</b>{children && <span>{children}</span>}</Text>
      {actions && <div className="screen-notice__actions">{actions}</div>}
    </div>
  );
}

export function NoticeButton({ icon: Icon, children, ...props }: { icon?: LucideIcon; children: ReactNode; loading?: boolean; disabled?: boolean; onClick: () => void }) {
  return <Button size="xs" variant="default" leftSection={Icon && <Icon size={IconSize.menu} />} {...props}>{children}</Button>;
}
