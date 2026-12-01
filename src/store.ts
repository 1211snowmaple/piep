import { LazyStore } from "@tauri-apps/plugin-store";
import { getIpc } from "@/services/ipc";

// アプリ全体で共有される単一のLazyStoreインスタンス
const nativeStore = new LazyStore("settings.json");
const previewSettings = new Map<string, unknown>();

export const store: Pick<LazyStore, "get" | "set" | "save"> = {
  async get<T>(key: string) {
    return getIpc().isPreview ? structuredClone(previewSettings.get(key)) as T | undefined : nativeStore.get<T>(key);
  },
  async set(key, value) {
    if (getIpc().isPreview) previewSettings.set(key, structuredClone(value));
    else await nativeStore.set(key, value);
  },
  async save() {
    if (!getIpc().isPreview) await nativeStore.save();
  },
};
