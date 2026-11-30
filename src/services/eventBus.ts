import type { EventCallback, UnlistenFn } from "@tauri-apps/api/event";
import { getIpc } from "./ipc";

export function onTauriEvent<T>(event: string, handler: EventCallback<T>): Promise<UnlistenFn> {
  return getIpc().listen<T>(event, handler);
}

/**
 * Installs an async Tauri listener while exposing a synchronous React cleanup.
 *
 * Tauri resolves `listen` asynchronously. A component can unmount before that
 * happens; assigning the resolved unlisten function to a local variable then
 * leaks the native listener forever. This wrapper immediately records the
 * disposal request and invokes a late unlisten as soon as it arrives.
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
