import { store } from "@/store";
import type { WatchId } from "@/types/library";

/**
 * 自動確認が動くのはアプリを開いている間。閉じていた間に過ぎた確認は、次に開いたとき一回にまとめる。
 */
export interface UpdateScheduleSettings {
  /** 実行時期が来ていれば、起動後に一回確認する。 */
  onStartup: boolean;
  /** 実行間隔の時間数。0 でも起動時の確認は設定できる。 */
  intervalHours: number;
  /** 新作だけを見る軽い確認にする。改稿は手動の確認に任せる。 */
  newWorksOnly: boolean;
  /** 候補を並べるか、候補の保存まで進めるか。 */
  mode: "check_only" | "auto_save";
  /** 自動確認で保存した作品を更新監視に加えるか。 */
  watchSaved: boolean;
  /** 結果を OS の通知で知らせるか。 */
  notify: boolean;
  /**
   * 確認する範囲。null はすべての監視対象（作品の監視も含む）。グループの
   * UUID なら、そのグループの作者・シリーズだけを確認する。
   */
  groupId: WatchId | null;
}

export const updateScheduleDefaults: UpdateScheduleSettings = {
  onStartup: false,
  intervalHours: 0,
  newWorksOnly: false,
  mode: "check_only",
  watchSaved: false,
  notify: true,
  groupId: null,
};

const SETTINGS_KEY = "update_schedule";
const LAST_RUN_KEY = "update_schedule_last_run";

/** 読み出した設定が範囲を外れていても、自動確認の間隔を扱える値にそろえる。 */
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 24 * 14;

export function normalizeSchedule(raw: unknown): UpdateScheduleSettings {
  const value = (raw ?? {}) as Partial<UpdateScheduleSettings>;
  const hours = Number(value.intervalHours);
  return {
    onStartup: value.onStartup === true,
    intervalHours: !Number.isFinite(hours) || hours <= 0
      ? 0
      : Math.min(MAX_INTERVAL_HOURS, Math.max(MIN_INTERVAL_HOURS, Math.round(hours))),
    newWorksOnly: value.newWorksOnly === true,
    mode: value.mode === "auto_save" ? "auto_save" : "check_only",
    watchSaved: value.watchSaved === true,
    notify: value.notify !== false,
    groupId: typeof value.groupId === "string" && value.groupId.trim() ? value.groupId.toLowerCase()
      : typeof value.groupId === "number" && Number.isSafeInteger(value.groupId) && value.groupId > 0 ? value.groupId : null,
  };
}

export async function loadSchedule(): Promise<UpdateScheduleSettings> {
  try {
    return normalizeSchedule(await store.get(SETTINGS_KEY));
  } catch {
    return { ...updateScheduleDefaults };
  }
}

export async function saveSchedule(settings: UpdateScheduleSettings): Promise<void> {
  const previous = await store.get<unknown>(SETTINGS_KEY);
  await store.set(SETTINGS_KEY, normalizeSchedule(settings));
  try {
    await store.save();
  } catch (error) {
    // 保存に失敗した値をメモリに残すと、画面を開き直したときだけ
    // 「保存済み」に見えて、再起動後に元へ戻ってしまう。
    await store.set(SETTINGS_KEY, previous ?? updateScheduleDefaults).catch(() => undefined);
    throw error;
  }
}

export async function readLastRun(): Promise<number | null> {
  try {
    const raw = await store.get<number>(LAST_RUN_KEY);
    return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
  } catch {
    return null;
  }
}

export async function writeLastRun(at: number): Promise<void> {
  await store.set(LAST_RUN_KEY, at);
  await store.save();
}

/**
 * `startup` は起動後の初回だけ。閉じていた間の確認をまとめ、一回の実行にする。
 */
export function isRunDue(
  settings: UpdateScheduleSettings,
  lastRun: number | null,
  now: number,
  startup: boolean,
): boolean {
  if (settings.onStartup && startup) {
    // 起動直後は、前回から間隔を空けているときだけ走らせる。間隔が無効の
    // ときは「開くたびに1回」が意図なので、そのまま走らせる。
    if (!settings.intervalHours) return true;
    return lastRun === null || now - lastRun >= settings.intervalHours * 3_600_000;
  }
  if (!settings.intervalHours) return false;
  if (lastRun === null) return !startup;
  return now - lastRun >= settings.intervalHours * 3_600_000;
}

/**
 * 設定画面に出す自動確認の説明。
 *
 * `groupName` は範囲にしたグループの名前。範囲がグループなのに名前が無いのは、
 * そのグループが消えたとき - 黙って広げも狭めもせず、止まっていると名乗る。
 */
export function describeSchedule(settings: UpdateScheduleSettings, groupName?: string | null): string {
  const what = `${settings.newWorksOnly ? "新作だけ" : ""}${settings.mode === "auto_save" ? "確認して保存" : settings.newWorksOnly ? "を確認" : "確認のみ"}`;
  if (!settings.onStartup && !settings.intervalHours) return "自動では実行しません";
  if (settings.groupId !== null && !groupName) return "範囲にしたグループが見つからないため、実行しません";
  const parts = [];
  if (settings.onStartup) parts.push("起動時");
  if (settings.intervalHours) parts.push(`${settings.intervalHours}時間ごと`);
  return `${parts.join(" と ")}に${what}${groupName ? `（「${groupName}」だけ）` : ""}`;
}
