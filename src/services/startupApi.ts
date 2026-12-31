import { invoke } from "@tauri-apps/api/core";
import { APP_VERSION } from "@/lib/version";
import { isTauriRuntime } from "@/services/dbApi";

/**
 * ライブラリはメインスレッドの外で開き、それが要る command は開くまで失敗する。
 * これが解決する前に呼んではならない。
 */
export async function waitForLibrary(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke<void>("startup_wait_for_library");
}

/** webview がこの設定を読めるようになる前に、ウィンドウの色が塗られる。 */
export async function rememberWindowColorScheme(scheme: "light" | "dark" | "auto"): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke<void>("startup_remember_color_scheme", { scheme });
}

/** ライブラリが開けないときは起動画面を残し、何が起きたかを示す。 */
export function showStartupFailure(error: unknown): void {
  const splash = document.querySelector(".startup-splash");
  const message = splash?.querySelector(".startup-splash__message");
  if (!splash || !message) return;
  splash.setAttribute("data-failed", "");
  message.textContent = "piepを起動できませんでした";
  const detail = document.createElement("p");
  detail.className = "startup-splash__detail";
  detail.textContent = String(error);
  const actions = document.createElement("div");
  actions.className = "startup-splash__actions";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.dataset.primary = "";
  retry.textContent = "再試行";
  retry.addEventListener("click", () => {
    retry.disabled = true;
    invoke<void>("startup_restart").catch(() => { retry.disabled = false; });
  });
  const copy = document.createElement("button");
  copy.type = "button";
  copy.textContent = "記録をコピー";
  copy.addEventListener("click", () => {
    navigator.clipboard.writeText(`piep ${APP_VERSION}\n${String(error)}`)
      .then(() => { copy.textContent = "コピーしました"; })
      .catch(() => undefined);
  });
  actions.append(retry, copy);
  splash.append(detail, actions);
}
