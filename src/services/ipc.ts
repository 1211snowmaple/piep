import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { previewIpc } from "./previewIpc";

interface Ipc {
  invoke: typeof invoke;
  listen: typeof listen;
  libraryFileUrl: (fingerprint: string) => string | null;
  maintenanceUnavailableReason: string | undefined;
}

const desktopIpc: Ipc = {
  invoke,
  listen,
  libraryFileUrl: (fingerprint) => convertFileSrc(fingerprint, "piep-library"),
  maintenanceUnavailableReason: undefined,
};
let ipc = desktopIpc;

/** 画面や問い合わせを開始する前に、起動時に一度選ぶ。 */
export function initializeIpc(isDesktop: boolean): void {
  ipc = isDesktop ? desktopIpc : previewIpc;
}

export function getIpc(): Ipc {
  return ipc;
}
