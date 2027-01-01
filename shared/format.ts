export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** index;
  return `${value.toLocaleString("ja-JP", { maximumFractionDigits: index === 0 ? 0 : 1 })} ${units[index]}`;
}

export function formatNumber(value: number | null | undefined): string {
  // 隣の `formatBytes` と `formatCompactCount` は有限かどうかを見るのに、
  // ここだけ見ていなかった。割り算の結果をそのまま渡すと画面に "NaN" や
  // "∞" が出る。件数として意味を持たない値は 0 として扱う。
  if (value == null || !Number.isFinite(value)) return "0";
  return value.toLocaleString("ja-JP");
}

/** 固定幅のサイドバーで項目名が折り返さないよう、6 桁以上を万単位にする。 */
export function formatCompactCount(value: number | null | undefined): string {
  const count = value ?? 0;
  if (!Number.isFinite(count)) return "0";
  if (count < 100_000) return count.toLocaleString("ja-JP");
  const man = count / 10_000;
  return man >= 100 ? `${Math.round(man).toLocaleString("ja-JP")}万` : `${man.toFixed(1)}万`;
}

export function parseDate(value: string): Date {
  // 日付だけの値は、その端末の表示でも同じ暦日になるように読む。
  const calendarDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (calendarDate) {
    const [, year, month, day] = calendarDate;
    const date = new Date(Number(year), Number(month) - 1, Number(day));
    if (date.getFullYear() !== Number(year) || date.getMonth() !== Number(month) - 1 || date.getDate() !== Number(day)) {
      return new Date(Number.NaN);
    }
    return date;
  }
  // SQLite の CURRENT_TIMESTAMP は時差の表記がなくても UTC。
  const timestamp = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)
    ? `${value.replace(" ", "T")}Z`
    : value;
  return new Date(timestamp);
}

const pad = (part: number) => String(part).padStart(2, "0");
type DateInput = string | number | Date | null | undefined;

function readDate(value: DateInput): Date | null {
  if (value === null || value === undefined || value === "") return null;
  return value instanceof Date ? value : typeof value === "number" ? new Date(value) : parseDate(value);
}
const unreadable = (value: DateInput) => typeof value === "string" ? value : "不明";
/** 画面に出さない暦日（`2026-12-11`）。日付の欄・絞り込み・ファイル名に使う。その端末の日で数える。 */
export function calendarDate(at: Date): string {
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}
const clock = (at: Date) => `${at.getHours()}:${pad(at.getMinutes())}`;
const fullDay = (at: Date) => `${at.getFullYear()}年${at.getMonth() + 1}月${at.getDate()}日`;

/*
 * 日付と時刻の書き方。置く場所で一つに決める（`docs/policy/05-frontend.md` の「日付と数」）。
 * 画面の側で `toLocaleDateString` などを直に呼ばない（`shared/formatRule.test.ts` が見張る）。
 *
 *   formatDateNumeric  一覧・カード・行・表の日付        2026/12/11
 *   formatDate         詳細と文章の中の日付              2026年12月11日
 *   formatDateTime     作品や版が持つ日時                2026年12月11日 2:10
 *   dayTime            アプリがした事・次にする事の時刻  今日 20:40 / 12月9日 6:04
 *   formatFreshness    最後に確かめた・つながった・読んだ 3時間前
 */

/** 詳細と文章の中の日付。 */
export function formatDate(value: DateInput): string {
  const at = readDate(value);
  if (!at) return "—";
  return Number.isNaN(at.getTime()) ? unreadable(value) : fullDay(at);
}

/** 作品や版が持つ日時。 */
export function formatDateTime(value: DateInput): string {
  const at = readDate(value);
  if (!at) return "—";
  return Number.isNaN(at.getTime()) ? unreadable(value) : `${fullDay(at)} ${clock(at)}`;
}

/** 日ごとに分けた行の中の時刻。 */
export function formatClock(value: DateInput): string {
  const at = readDate(value);
  return !at || Number.isNaN(at.getTime()) ? "" : clock(at);
}

/** 日ごとの見出し。「2026年12月11日（金）」。 */
export function formatDayHeading(value: DateInput): string {
  const at = readDate(value);
  if (!at) return "—";
  return Number.isNaN(at.getTime()) ? unreadable(value) : `${fullDay(at)}（${"日月火水木金土"[at.getDay()]}）`;
}

/** アプリがした事・次にする事の時刻。近い日は「今日」「昨日」「明日」にし、今年のうちは年を省く。 */
export function dayTime(value: DateInput, now: Date = new Date()): string {
  const at = readDate(value);
  if (!at) return "—";
  if (Number.isNaN(at.getTime())) return unreadable(value);
  const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(at)) / 86_400_000);
  const near = days === 0 ? "今日" : days === 1 ? "昨日" : days === -1 ? "明日" : null;
  if (near) return `${near} ${clock(at)}`;
  return at.getFullYear() === now.getFullYear() ? `${at.getMonth() + 1}月${at.getDate()}日 ${clock(at)}` : `${fullDay(at)} ${clock(at)}`;
}

/**
 * 「いつ確認したか」を、鮮度として読める形にする。
 *
 * 確認日は「何月何日か」より「どれだけ経ったか」が知りたい情報なので、
 * 近いうちは相対で書く。ただし遠くなると相対は読みにくくなる
 * （「183日前」より「2026年2月20日」のほうが早く分かる）ので、
 * 30日を越えたら絶対日付へ戻す。
 *
 * 基準時刻を渡せるようにしてあるのは、時計を止めて試せるようにするため。
 */
export function formatFreshness(value: DateInput, now: Date = new Date()): string {
  const at = readDate(value);
  if (!at) return "—";
  if (Number.isNaN(at.getTime())) return unreadable(value);
  // 未来の時刻は「これから」ではなく、時計のずれとして扱う。
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return "たった今";
  if (minutes < 60) return `${minutes}分前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間前`;
  const days = Math.floor(hours / 24);
  return days <= 30 ? `${days}日前` : formatDate(at);
}

/** 一覧・カード・行・表の日付。桁がそろい、狭い所に収まる。 */
export function formatDateNumeric(value: DateInput): string {
  const at = readDate(value);
  if (!at) return "—";
  return Number.isNaN(at.getTime()) ? unreadable(value) : `${at.getFullYear()}/${pad(at.getMonth() + 1)}/${pad(at.getDate())}`;
}

/** 1 分未満は、進捗の欄で読みやすい秒だけの表記にする。 */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "—";
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}秒`;
  const minutes = Math.floor(rounded / 60);
  if (minutes < 60) {
    const rest = rounded % 60;
    return rest ? `${minutes}分${rest}秒` : `${minutes}分`;
  }
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes ? `${hours}時間${restMinutes}分` : `${hours}時間`;
}

/** 毎秒 1 件未満の処理速度は、読みやすいように分単位で示す。 */
export function formatRate(perSecond: number | null | undefined, unit = "件"): string {
  if (perSecond === null || perSecond === undefined || !Number.isFinite(perSecond) || perSecond <= 0) return "—";
  if (perSecond >= 10) return `${Math.round(perSecond).toLocaleString("ja-JP")} ${unit}/秒`;
  if (perSecond >= 1) return `${perSecond.toFixed(1)} ${unit}/秒`;
  return `${(perSecond * 60).toFixed(1)} ${unit}/分`;
}

/** 作品の種類の呼び名。 */
export const CONTENT_TYPE_LABELS: Record<string, string> = {
  novel: "小説",
  article: "記事",
  image: "画像",
  file: "ファイル",
  text: "テキスト",
};

export function contentTypeLabel(value: string): string {
  return CONTENT_TYPE_LABELS[value] ?? value;
}

export function errorMessage(error: unknown): string {
  // JSON.stringify は undefined を返しうる（undefined・関数・Symbol）。
  // 受け取ったものをそのまま .trim() すると、エラーを言葉にする途中で
  // 別のエラーを投げることになる - 一番やってはいけない場所で。
  if (error === null || error === undefined) return "不明なエラー";
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : (() => {
    try { return JSON.stringify(error) ?? "不明なエラー"; } catch { return "不明なエラー"; }
  })();
  let message = raw.trim();
  try {
    const parsed = JSON.parse(message) as { message?: unknown; error?: unknown };
    if (typeof parsed.message === "string") message = parsed.message;
    else if (typeof parsed.error === "string") message = parsed.error;
  } catch { /* Tauri のエラーはたいてい素の文字列。 */ }
  message = message
    .replace(/(?:,?\s*)body:\s*[\s\S]*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!message) return "処理に失敗しました。もう一度お試しください";
  return message.length > 280 ? `${message.slice(0, 279)}…` : message;
}
