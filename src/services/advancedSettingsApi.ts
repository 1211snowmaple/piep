import { getIpc } from "./ipc";
export { PREVIEW_ADVANCED_SPECS } from "@/mocks/demoAdvancedSettings";

/**
 * 詳細設定。`src-tauri/src/commands/settings.rs` と対になる。
 *
 * 項目・既定・範囲は Rust の `advanced_settings.rs` が一つだけ持ち、画面はそれを受け取って
 * 入力欄を作る。範囲の外は Rust が断る。
 */

export type AdvancedSettingUnit = "milliseconds" | "seconds" | "minutes" | "days" | "count" | "charsPerMinute" | "toggle";
export type AdvancedSettingGroup = "source" | "history" | "server" | "assist" | "reading";

export interface AdvancedSettingSpec {
  key: string;
  label: string;
  group: AdvancedSettingGroup;
  unit: AdvancedSettingUnit;
  default: number;
  min: number;
  max: number;
}

export interface AdvancedSettings {
  specs: AdvancedSettingSpec[];
  values: Record<string, number>;
}

export function defaultAdvancedValues(specs: AdvancedSettingSpec[]): Record<string, number> {
  return Object.fromEntries(specs.map((spec) => [spec.key, spec.default]));
}

export function getAdvancedSettings(): Promise<AdvancedSettings> {
  return getIpc().invoke<AdvancedSettings>("settings_advanced_get");
}

/** 丸ごと置き換える。範囲の外があれば何も変えずに断られる。 */
export function saveAdvancedSettings(values: Record<string, number>): Promise<AdvancedSettings> {
  return getIpc().invoke<AdvancedSettings>("settings_advanced_save", { values });
}
