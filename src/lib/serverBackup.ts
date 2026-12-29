import { formatNumber } from "@/lib/format";
import { relativeTime } from "@/lib/serverFormat";

/** 画面から変えられる、毎日のバックアップの設定。 */
export interface ServerBackupSettings {
  enabled: boolean;
  /** 毎日始める時刻（`04:00`）。切っている間も覚えている。 */
  time: string;
  /** 日ごとに残す数。 */
  keep: number;
  /** それより古い分から、週ごとに残す数。 */
  weekly: number;
}

/** 単独サーバーが作る、配信中のライブラリのバックアップの様子。 */
export interface ServerBackup extends ServerBackupSettings {
  running: boolean;
  lastAt: string | null;
  copies: number;
  failed: boolean;
  /** バックアップ後のコマンドの様子。設定が無いか、まだ動かしていなければ null。 */
  after: { state: "pending" } | { state: "exited"; code: number } | { state: "failed" } | null;
}

export function backupState({ running, lastAt, copies, after }: ServerBackup): string {
  if (running) return after?.state === "pending" ? "バックアップ後のコマンドを動かしています" : "作っています";
  if (!lastAt) return "まだ作っていません";
  return `前回 ${relativeTime(lastAt)}・${formatNumber(copies)} 個を保管`;
}

/** 前回うまくいかなかったことと、確かめる所。作っている間と、問題が無いときは空。 */
export function backupProblems({ running, failed, after }: ServerBackup): string[] {
  if (running) return [];
  const problems = failed ? ["前回は作れませんでした。サーバーの空き容量と記録を確かめてください"] : [];
  if (after?.state === "failed") problems.push("バックアップ後のコマンドを終えられませんでした。サーバーの記録を確かめてください");
  if (after?.state === "exited" && after.code !== 0) problems.push(`バックアップ後のコマンドが失敗しました（終了コード ${after.code}）`);
  return problems;
}
