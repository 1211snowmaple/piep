import {
  open,
  type DialogFilter,
  type ConfirmDialogOptions,
  type MessageDialogOptions,
  type OpenDialogOptions,
} from "@tauri-apps/plugin-dialog";

export async function openSingleDialog(options?: OpenDialogOptions): Promise<string | null> {
  const result = await open({ ...options, multiple: false });
  return typeof result === "string" ? result : null;
}

export type { ConfirmDialogOptions, DialogFilter, MessageDialogOptions, OpenDialogOptions };
