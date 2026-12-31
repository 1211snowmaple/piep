import type { ReactNode } from "react";
import { ActionIcon, Button, Loader, Progress, Tooltip } from "@mantine/core";
import { Icons, IconSize } from "@/lib/icons";
import { formatDate } from "@/lib/format";
import type { ActivityView } from "./activityRows";

export interface ActivityLogEntry {
  id: string | number;
  level: "info" | "success" | "warn" | "error";
  message: string;
  createdAt: string;
}

function clock(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString("ja-JP", { hour: "numeric", minute: "2-digit" });
}

/**
 * 処理の一行。何をしているか・いまの状態・できる操作を同じ場所に置く。
 *
 * 進み具合の棒は行の下端に重ね、現れても消えても行の高さを変えない。
 */
export function ActivityRow({ view, actions, open = false, onToggle, trailing, children }: {
  view: ActivityView;
  actions?: ReactNode;
  open?: boolean;
  /** 記録がない処理では渡さない。 */
  onToggle?: () => void;
  /** 記録の開閉の代わりに右端へ置く操作。 */
  trailing?: ReactNode;
  children?: ReactNode;
}) {
  const Icon = view.icon;
  const working = view.tone === "active";
  const toggleLabel = `${view.title}の記録を${open ? "閉じる" : "見る"}`;
  return (
    <li className="activity-row" data-tone={view.tone}>
      <div className="activity-row__head"><div className="activity-row__main">
        <span className="activity-row__icon">{working && view.progress === null ? <Loader size={18} aria-hidden /> : <Icon size={IconSize.action} />}</span>
        <div className="activity-row__copy">
          <p className="activity-row__title"><b>{view.title}</b>{view.subject && <span>{view.subject}</span>}</p>
          <p className="activity-row__facts"><b>{view.state}</b>{view.facts.map((fact, index) => <span key={index}>{fact}</span>)}</p>
        </div>
        <time className="activity-row__time" dateTime={view.updatedAt} title={formatDate(view.updatedAt, true)}>{clock(view.updatedAt)}</time>
        <div className="activity-row__actions">{actions}</div>
        {onToggle ? (
          <Tooltip label={open ? "記録を閉じる" : "記録を見る"}>
            <ActionIcon variant="subtle" color="gray" size={32} aria-label={toggleLabel} aria-expanded={open} onClick={onToggle}>
              <Icons.expand size={IconSize.action} style={{ transform: open ? "rotate(180deg)" : undefined }} />
            </ActionIcon>
          </Tooltip>
        ) : <span>{trailing}</span>}
      </div>
      {view.progress !== null && <Progress className="activity-row__bar" size={3} radius={0} value={view.progress} color={working ? undefined : "gray"} aria-label={`${view.title}の進み具合`} />}</div>
      {open && <div className="activity-row__logs">{children}</div>}
    </li>
  );
}

const LOG_ICON = { info: null, success: Icons.confirm, warn: Icons.warning, error: Icons.error } as const;

/** 処理の記録。新しい順。 */
export function ActivityLog({ logs, loading, onOlder }: { logs: ActivityLogEntry[]; loading?: boolean; onOlder?: () => void }) {
  if (!logs.length) return <p className="activity-log__empty" role="status">{loading ? "記録を読み込んでいます" : "記録はありません"}</p>;
  return (
    <>
      <ol className="activity-log">
        {[...logs].reverse().map((log) => {
          const Icon = LOG_ICON[log.level];
          return (
            <li key={log.id} data-level={log.level}>
              <time dateTime={log.createdAt}>{formatDate(log.createdAt, true)}</time>
              <span>{Icon && <Icon size={IconSize.menu} aria-label={log.level === "error" ? "エラー" : log.level === "warn" ? "注意" : "成功"} />}</span>
              <p>{log.message}</p>
            </li>
          );
        })}
      </ol>
      {onOlder && <Button variant="default" size="xs" loading={loading} onClick={onOlder}>以前の記録を読み込む</Button>}
    </>
  );
}
