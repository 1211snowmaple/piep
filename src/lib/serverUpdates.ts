import { formatNumber } from "@/lib/format";
import { dayTime } from "@/lib/serverFormat";

/** 取得元ひとつの、サーバーが確かめる間隔と上限。 */
export interface ServerSourcePlan {
  /** 新作を確かめる間隔（時間）。0 なら確かめない。 */
  newWorksHours: number;
  /** 改稿の確認が監視対象を一周する日数。0 なら確かめない。 */
  revisionDays: number;
  /** 一日に保存する作品の上限。 */
  dailySaves: number;
}

export type ServerUpdateSourceKey = "pixiv" | "fanbox";

export interface ServerUpdateSettings {
  enabled: boolean;
  /** 始める時刻（`03:00`）。間隔はこの時刻から数える。 */
  time: string;
  pixiv: ServerSourcePlan;
  fanbox: ServerSourcePlan;
}

/** 新作か改稿の、一回の確認の結果。 */
export interface ServerUpdateCheck {
  /** 保存した作品を聞くときの名前。確かめる相手が無かったときは null。 */
  id: string | null;
  source: string;
  newWorksOnly: boolean;
  /** UNIX 時刻のミリ秒。 */
  startedAt: number;
  status: string | null;
  processed: number;
  totals: number;
  saved: number;
  errors: number;
  held: number;
}

export interface ServerUpdateSource extends ServerSourcePlan {
  source: ServerUpdateSourceKey;
  /** 接続を預かっているか。 */
  connected: boolean;
  /** 預かっている接続の期限が切れている。渡し直すまで確かめられない。 */
  expired: boolean;
  savedToday: number;
  /** 次に始めるころ（UNIX 時刻のミリ秒）。始めないときは null。 */
  nextNewWorks: number | null;
  nextRevisions: number | null;
  lastNewWorks: ServerUpdateCheck | null;
  lastRevisions: ServerUpdateCheck | null;
}

/** サーバーが行う、監視している作品の定期の確認と保存。 */
export interface ServerUpdates {
  /** 配っているライブラリがあり、入れられるか。 */
  available: boolean;
  enabled: boolean;
  time: string;
  /** 待っているか動いている確認がある。 */
  checking: boolean;
  sources: ServerUpdateSource[];
}

/** 確認で保存した作品。 */
export interface ServerSavedWork {
  source: string;
  sourceId: string;
  title: string;
  author: string | null;
}

export const SERVER_UPDATE_SOURCES = [
  { key: "pixiv", label: "pixiv" },
  { key: "fanbox", label: "FANBOX" },
] as const;

export function planOf(updates: ServerUpdates): ServerUpdateSettings {
  const plan = (key: ServerUpdateSourceKey): ServerSourcePlan => {
    const { newWorksHours = 24, revisionDays = 7, dailySaves = 300 } = updates.sources.find((item) => item.source === key) ?? {};
    return { newWorksHours, revisionDays, dailySaves };
  };
  return { enabled: updates.enabled, time: updates.time, pixiv: plan("pixiv"), fanbox: plan("fanbox") };
}

export function hoursLabel(hours: number): string {
  if (hours === 0) return "確認しない";
  if (hours === 24) return "1日1回";
  return hours % 24 === 0 ? `${hours / 24}日ごと` : `${hours}時間ごと`;
}

export function daysLabel(days: number): string {
  if (days === 0) return "確認しない";
  return days === 1 ? "毎日すべて" : `${days}日で一周`;
}

const working = (status: string | null) => status === "queued" || status === "running" || status === "canceling";

/** 一回の確認の結果。確かめたことだけを書く。 */
export function checkResult(check: ServerUpdateCheck): string {
  const kind = check.newWorksOnly ? "新作" : "改稿";
  const extra = [
    check.held > 0 ? `保留 ${formatNumber(check.held)}件` : null,
    check.errors > 0 ? `失敗 ${formatNumber(check.errors)}件` : null,
  ].filter(Boolean).map((text) => `・${text}`).join("");
  const saved = check.saved > 0 ? `${formatNumber(check.saved)}作品を保存` : null;
  switch (check.status) {
    case null: return "監視対象がありません";
    case "canceling": return `${kind}の確認を中止しています`;
    case "queued": return `${kind}の確認を待っています`;
    case "running": return `${kind}を確認しています（${formatNumber(check.processed)} / ${formatNumber(check.totals)}件）`;
    case "auth_required": return "接続の期限が切れています";
    case "paused": return `${saved ? `${saved}・` : ""}途中で止まりました。残りは次に確認します${extra}`;
    case "failed": return `${saved ? `${saved}・` : ""}完了できませんでした${extra}`;
    case "canceled": return `${saved ? `${saved}・` : ""}中止しました${extra}`;
    default: return `${saved ?? `${kind}はありませんでした`}${extra}`;
  }
}

/** いちばん新しい確認。動いているものがあればそれを選ぶ。 */
export function latestCheck({ lastNewWorks, lastRevisions }: ServerUpdateSource): ServerUpdateCheck | null {
  const checks = [lastNewWorks, lastRevisions].filter((check): check is ServerUpdateCheck => check !== null);
  return checks.find((check) => working(check.status)) ?? checks.sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
}

/** 取得元ひとつの自動保存の様子。`where` は、接続を渡せる画面にいるかどうかで変える案内。 */
export function sourceState(source: ServerUpdateSource | undefined, where: { share: string; renew: string }): { text: string; bad: boolean } {
  const last = source && latestCheck(source);
  if (!source?.connected) return { text: where.share, bad: false };
  if (source.expired) return { text: `接続の期限が切れています。${where.renew}`, bad: true };
  if (!last) return { text: "まだ確認していません", bad: false };
  if (last.status === "auth_required") return { text: "接続を渡し直しました。次の予定で確認します", bad: false };
  return { text: `${dayTime(new Date(last.startedAt))} ${checkResult(last)}`, bad: last.status === "failed" };
}

/** 「次回 今日 18:00ごろ」。いつ始まるかが決まっていなければ null。 */
export function nextLabel(at: number | null, now = Date.now()): string | null {
  if (at === null) return null;
  return at <= now ? "まもなく始めます" : `次回 ${dayTime(new Date(at), new Date(now))}ごろ`;
}

export function nextCheck({ nextNewWorks, nextRevisions }: ServerUpdateSource): number | null {
  if (nextNewWorks === null || nextRevisions === null) return nextNewWorks ?? nextRevisions;
  return Math.min(nextNewWorks, nextRevisions);
}
