import { formatNumber, formatFreshness } from "@/lib/format";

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
  /** 中止を頼んで、止まるのを待っているか。 */
  stopping?: boolean;
  /** 最後に作ろうとした分を中止していれば、それを始めた時刻。 */
  stoppedAt?: string | null;
  lastAt: string | null;
  copies: number;
  failed: boolean;
  /** バックアップ後のコマンドの様子。設定が無いか、まだ動かしていなければ null。 */
  after: { state: "pending" } | { state: "exited"; code: number } | { state: "failed" } | null;
}

/** 残っているバックアップの一つ。 */
export interface ServerBackupCopy {
  /** 消すときと戻すときの名前。 */
  name: string;
  at: string | null;
  works: number | null;
  /** 前の写しから増えた分。控えを残す前に作った物は null。 */
  addedBytes: number | null;
}

export interface ServerBackupList {
  folder: string;
  /** 決めなければ使う置き場か。 */
  defaultFolder: boolean;
  /** 配っているライブラリと同じドライブか。 */
  sameDrive: boolean;
  /** 保存先を開けない（ドライブが外れているなど）。 */
  unreachable: boolean;
  freeBytes: number | null;
  copies: ServerBackupCopy[];
}

/** 「毎日 6:15に作成し、7日分と、その前の4週分を残します」。 */
export function backupPlan({ enabled, time, keep, weekly }: ServerBackupSettings): string {
  if (!enabled) return "毎日は作りません。押したときだけ作ります。オンにすると、今日の時刻を過ぎていればすぐ作り始めます";
  const older = weekly > 0 ? `と、その前の${weekly}週分` : "";
  return `毎日 ${time.replace(/^0/, "")}に作成し、${keep}日分${older}を残します`;
}

/** 次の予定の時刻。切っているか、時刻が決まっていなければ null。 */
export function nextBackup({ enabled, time, running, lastAt, stoppedAt }: ServerBackup, now = new Date()): Date | null {
  const [hours = NaN, minutes = NaN] = time.split(":").map(Number);
  if (!enabled || running || Number.isNaN(hours) || Number.isNaN(minutes)) return null;
  const next = new Date(now);
  next.setHours(hours, minutes, 0, 0);
  // 今日の分がまだなら、時刻を過ぎていてもまもなく始まる。中止した日は、もう作らない。
  if (next <= now && [lastAt, stoppedAt].some((at) => at && new Date(at) >= next)) next.setDate(next.getDate() + 1);
  return next;
}

/** 最後の分を、できあがる前に中止したか。同じ時刻の物が残っていれば、止めたのは後のコマンドだけ。 */
export const stoppedCopying = ({ stoppedAt, lastAt }: Pick<ServerBackup, "stoppedAt" | "lastAt">) => Boolean(stoppedAt) && stoppedAt !== lastAt;

export function backupState({ running, stopping, stoppedAt, lastAt, copies, after }: ServerBackup): string {
  if (running && stopping) return "中止しています";
  if (running) return after?.state === "pending" ? "バックアップ後のコマンドを動かしています" : "作っています";
  if (stoppedCopying({ stoppedAt, lastAt })) return copies > 0 ? `前回は中止しました・${formatNumber(copies)}回分を保管` : "前回は中止しました";
  if (!lastAt) return "まだ作っていません";
  return `前回 ${formatFreshness(lastAt)}・${formatNumber(copies)}回分を保管${stoppedAt ? "。後のコマンドは中止しました" : ""}`;
}

/** 前回うまくいかなかったことと、確かめる所。作っている間と、問題が無いときは空。 */
export function backupProblems({ running, failed, after }: ServerBackup): string[] {
  if (running) return [];
  const problems = failed ? ["前回は作れませんでした。サーバーの空き容量と記録を確かめてください"] : [];
  if (after?.state === "failed") problems.push("バックアップ後のコマンドを終えられませんでした。サーバーの記録を確かめてください");
  if (after?.state === "exited" && after.code !== 0) problems.push(`バックアップ後のコマンドが失敗しました（終了コード ${after.code}）`);
  return problems;
}
