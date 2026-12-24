import type { EventCallback, UnlistenFn } from "@tauri-apps/api/event";
import { getIpc } from "./ipc";

export function onTauriEvent<T>(event: string, handler: EventCallback<T>): Promise<UnlistenFn> {
  return getIpc().listen<T>(event, handler);
}

/**
 * 非同期の Tauri の listener を取り付けつつ、React 向けに同期の後始末を返す。
 *
 * Tauri の `listen` は非同期に解決する。解決の前に部品が unmount されることがあり、
 * 解決した解除関数をその後でローカル変数に入れると、ネイティブの listener が永久に漏れる。
 * この wrapper は破棄の要求をすぐに記録し、遅れて届いた解除関数をその場で呼ぶ。
 */
export function subscribeTauriEvent<T>(event: string, handler: EventCallback<T>): UnlistenFn {
  let disposed = false;
  let unlisten: UnlistenFn | undefined;
  void onTauriEvent<T>(event, handler)
    .then((registered) => {
      if (disposed) registered();
      else unlisten = registered;
    })
    .catch((error) => {
      console.error(`Tauriイベント「${event}」を購読できませんでした`, error);
    });
  return () => {
    disposed = true;
    unlisten?.();
    unlisten = undefined;
  };
}
