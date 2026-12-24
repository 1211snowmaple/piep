import { isTauriRuntime } from "@/services/dbApi";

type Guard = () => boolean;

/**
 * 何から守るのか。
 *
 * 二つは別の話である。書きかけの本文は、画面を離れれば消える - どちらでも
 * 止めて訊く。一方、走っている保存はアプリの中では続いていて、進行状況も
 * 中止もアクティビティから触れる。移動のたびに「失われるかもしれません」と
 * 訊くのは、事実でないうえ邪魔でしかない。閉じるときだけは本当に消える。
 */
type UnsavedGuardScope = "close" | "navigate";

const ALL_SCOPES: readonly UnsavedGuardScope[] = ["close", "navigate"];

const guards = new Map<Guard, readonly UnsavedGuardScope[]>();

/**
 * いま失われる作業があるかの確認を登録する。
 * 登録を解除する関数を返す。
 */
export function registerUnsavedGuard(guard: Guard, scopes: readonly UnsavedGuardScope[] = ALL_SCOPES): () => void {
  guards.set(guard, scopes);
  return () => { guards.delete(guard); };
}

export function hasUnsavedWork(scope: UnsavedGuardScope = "close"): boolean {
  for (const [guard, scopes] of guards) {
    if (!scopes.includes(scope)) continue;
    try {
      if (guard()) return true;
    } catch {
      /* 壊れた guard のせいでウィンドウが閉じられなくなってはならない。 */
    }
  }
  return false;
}

/**
 * `beforeunload` はブラウザーだけの約束事。Tauri のウィンドウを閉じても起きないので、
 * 未保存の編集が確認もなく消えていた。これはネイティブの閉じる要求に取り付ける。
 *
 * どの失敗の経路でも、ウィンドウは閉じられる。終了できないアプリに利用者を閉じ込めるのは、
 * 下書きを失うよりずっと悪い。
 */
export async function installCloseGuard(confirmDiscard: () => Promise<boolean>) {
  if (!isTauriRuntime()) return () => undefined;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const appWindow = getCurrentWindow();
    let closing = false;
    let confirmationPending = false;
    return await appWindow.onCloseRequested(async (event) => {
      if (closing || (!confirmationPending && !hasUnsavedWork("close"))) return;
      event.preventDefault();
      if (confirmationPending) return;
      confirmationPending = true;
      let discard = false;
      try {
        discard = await confirmDiscard();
      } catch {
        discard = true;
      }
      if (!discard) {
        confirmationPending = false;
        return;
      }
      closing = true;
      try {
        await appWindow.destroy();
      } catch {
        // `closing` は、ネイティブのウィンドウがどうしても閉じられないときに移動の guard を
        // 無効にせず、代わりの閉じる要求を通すためのもの。
        await appWindow.close().catch(() => { closing = false; });
      } finally {
        confirmationPending = false;
      }
    });
  } catch {
    return () => undefined;
  }
}
