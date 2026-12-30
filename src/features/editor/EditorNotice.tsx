import type { ReactNode } from "react";
import { Text } from "@mantine/core";
import { Icons, IconSize } from "@/lib/icons";

/** 本文の列の上に留まる知らせ。スクロールしても隠れず、解消すると消える。 */
export function EditorNotice({ kind, title, message, actions }: { kind: "error" | "warning" | "info"; title: string; message?: ReactNode; actions?: ReactNode }) {
  const Icon = kind === "info" ? Icons.info : Icons.warning;
  return (
    <div className="editor-notice" data-kind={kind} role={kind === "error" ? "alert" : "status"}>
      <Icon size={IconSize.action} className="editor-notice__icon" aria-hidden />
      <div className="editor-notice__text">
        <Text size="sm" fw={700}>{title}</Text>
        {message && <Text size="xs" c="dimmed">{message}</Text>}
      </div>
      {actions && <div className="editor-notice__actions">{actions}</div>}
    </div>
  );
}
