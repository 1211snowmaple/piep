// サーバーの自動保存の間隔と結果の言い方。デスクトップ版・管理画面・携帯で同じにする。
import { dayTime } from "./dayTime";
import { formatNumber } from "./format";

/** 一回の確認の結果。 */
export type CheckOutcome = { newWorksOnly: boolean; status: string | null; processed: number; totals: number; saved: number; errors: number; held: number };

/** 選べる間隔。0 は確認しない。 */
export const HOURS = [1, 2, 3, 4, 6, 8, 12, 24, 48, 72, 168, 0];
export const REVISION_DAYS = [1, 3, 7, 14, 30, 0];

/** 選べる値。設定ファイルで決めた値も、選び直すまで失わない。 */
export function choices(values: number[], current: number, label: (value: number) => string) {
  const all = values.includes(current) ? values : [...values, current].sort((a, b) => (a || Infinity) - (b || Infinity));
  return all.map((value) => ({ value: String(value), label: label(value) }));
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

/** 一回の確認の結果。確かめたことだけを書く。 */
export function checkResult(check: CheckOutcome): string {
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

/** 「次回 今日 18:00ごろ」。いつ始まるかが決まっていなければ null。 */
export function nextLabel(at: number | null, now = Date.now()): string | null {
  if (at === null) return null;
  return at <= now ? "まもなく始めます" : `次回 ${dayTime(new Date(at), new Date(now))}ごろ`;
}
