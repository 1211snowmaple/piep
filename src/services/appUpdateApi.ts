import { check, type Update } from "@tauri-apps/plugin-updater";
import { isTauriRuntime } from "@/services/dbApi";

/**
 * piep 自身の版を上げるための入り口。
 *
 * 「更新」という言葉はこのアプリでは二つの意味を持つ。作品の更新監視
 * （`features/updates`）は保存元に新しい話が出ていないかを見るもので、こちらは
 * アプリの実行ファイルそのものを入れ替える。混ざると危険なので、名前と場所を
 * 分けてある。
 *
 * 配布物の署名検証は Tauri 側で行われる。公開鍵が tauri.conf.json に無ければ
 * 確認は失敗し、その理由がそのまま呼び出し側へ返る。
 */

export type { Update };

interface AppUpdateProgress {
  downloaded: number;
  /** 配信側が長さを告げないことがあるので、割合を出せるとは限らない。 */
  total: number | null;
}

/**
 * 新しい版があれば返す。無ければ `null`。
 *
 * ブラウザプレビューには入れ替える実行ファイルが無いので、そこでは常に `null`。
 */
export async function checkForAppUpdate(): Promise<Update | null> {
  if (!isTauriRuntime()) return null;
  return (await check()) ?? null;
}

/**
 * 落としている途中か、落とし終えた更新。
 *
 * 画面の外に置くのは、設定を離れて戻ったときに落とし直させないため。
 */
let pending: { update: Update; done: Promise<void> } | null = null;

export function pendingAppUpdate(): { update: Update; done: Promise<void> } | null {
  return pending;
}

/**
 * 落とすところまで。入れ替えは呼び出し側の判断に残す。
 *
 * Windows では入れ替えを始めた瞬間に piep が終わる。落とすのと続けて行うと、
 * 読んでいる途中で閉じてしまうので分けてある。
 */
export function downloadAppUpdate(
  update: Update,
  onProgress?: (progress: AppUpdateProgress) => void,
): Promise<void> {
  let downloaded = 0;
  let total: number | null = null;
  const done = update.download((event) => {
    if (event.event === "Started") {
      total = event.data.contentLength ?? null;
      downloaded = 0;
    } else if (event.event === "Progress") {
      downloaded += event.data.chunkLength;
    }
    onProgress?.({ downloaded, total });
  });
  pending = { update, done };
  done.catch(() => { pending = null; });
  return done;
}

/** 落とした版に入れ替える。成功すると piep はここで終わり、インストーラーが新しい版を開く。 */
export async function installAppUpdate(update: Update): Promise<void> {
  try {
    await update.install();
  } finally {
    pending = null;
  }
}
