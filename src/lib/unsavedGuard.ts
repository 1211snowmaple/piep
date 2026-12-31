import { isTauriRuntime } from "@/services/dbApi";

type Guard = () => boolean;

/**
 * 何から守るのか。
 *
 * 二つは別の話である。書きかけの本文は、画面を離れれば消える - どちらでも
 * 止めて訊く。一方、走っている保存はアプリの中では続いていて、進行状況も
 * 中止も処理状況から触れる。移動のたびに「失われるかもしれません」と
 * 訊くのは、事実でないうえ邪魔でしかない。閉じるときだけは本当に消える。
 */
type UnsavedGuardScope = "close" | "navigate";

const ALL_SCOPES: readonly UnsavedGuardScope[] = ["close", "navigate"];

/** 書きかけを保存する。保存できたら `true`。できなければ理由を画面に出して `false`。 */
type SaveWork = () => Promise<boolean>;

const guards = new Map<Guard, { scopes: readonly UnsavedGuardScope[]; save?: SaveWork }>();

/**
 * いま失われる作業があるかの確認を登録する。
 * 登録を解除する関数を返す。
 */
export function registerUnsavedGuard(guard: Guard, scopes: readonly UnsavedGuardScope[] = ALL_SCOPES, save?: SaveWork): () => void {
  guards.set(guard, { scopes, save });
  return () => { guards.delete(guard); };
}

function unsaved(scope: UnsavedGuardScope) {
  return [...guards].filter(([guard, { scopes }]) => {
    if (!scopes.includes(scope)) return false;
    try {
      return guard();
    } catch {
      /* 壊れた guard のせいでウィンドウが閉じられなくなってはならない。 */
      return false;
    }
  }).map(([, entry]) => entry);
}

export function hasUnsavedWork(scope: UnsavedGuardScope = "close"): boolean {
  return unsaved(scope).length > 0;
}

/**
 * いま失われる作業を全部保存する手立て。一つでも保存できない作業があれば `null` を返し、
 * 「保存して移動」を出さない（保存したつもりで残りが消えるのを防ぐ）。
 */
export function unsavedWorkSaver(scope: UnsavedGuardScope): SaveWork | null {
  const saves = unsaved(scope).map((entry) => entry.save);
  if (!saves.length || saves.some((save) => !save)) return null;
  return async () => {
    for (const save of saves) if (!(await save!())) return false;
    return true;
  };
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
