import { useEffect, useRef } from "react";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { isTauriRuntime, listUpdateTargets, listWatchGroups } from "@/services/dbApi";
import { listUpdateJobsCommand, startUpdateJobCommand, type StartUpdateJobRequest } from "@/services/updateJobApi";
import { isUpdateJobActive, isUpdateJobTerminal, type UpdateJobSnapshot, type UpdateJobSummary } from "@/features/updates/updateJobs";
import { isRunDue, loadSchedule, readLastRun, writeLastRun } from "@/features/updates/updateSchedule";
import { sourcesLeftToServer } from "@/features/updates/serverUpdates";
import { shelfSearch, shelfStatus } from "@/services/shelfApi";
import type { WatchId } from "@/types/library";

/** 自動確認が実行時期に達したかを調べる間隔。 */
const TICK_MS = 5 * 60_000;
/** 初回の確認を起動処理と重ねないため、少し待つ。 */
const STARTUP_DELAY_MS = 8_000;
const SOURCES = ["pixiv", "fanbox"];

/**
 * ウィンドウを見ている間は画面にも同じ知らせが出るため、OS の通知はアプリが背面にいるときに出す。
 */
async function notify(title: string, body: string) {
  if (typeof document !== "undefined" && document.hasFocus()) return;
  try {
    const granted = (await isPermissionGranted()) || (await requestPermission()) === "granted";
    if (granted) sendNotification({ title, body });
  } catch {
    /* 通知が使えない環境でも、確認そのものは済んでいる。 */
  }
}

function describeResult(snapshot: UpdateJobSnapshot | UpdateJobSummary): string {
  const parts = [`確認 ${snapshot.processed}件`];
  if (snapshot.candidateCount) parts.push(`候補 ${snapshot.candidateCount}件`);
  if (snapshot.savedCount) parts.push(`保存 ${snapshot.savedCount}件`);
  if (snapshot.errorCount) parts.push(`エラー ${snapshot.errorCount}件`);
  if (snapshot.heldCount) parts.push(`保留 ${snapshot.heldCount}件`);
  return parts.join(" · ");
}

/**
 * 開いている間だけ自動確認を動かし、すでに実行中のジョブがあれば待つ。
 * 開始できなかった回を再試行できるよう、実行時刻は開始が受け付けられた後に記録する。
 */
export function useUpdateScheduler(enabled = isTauriRuntime()) {
  const running = useRef(false);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;

    const tick = async (startup: boolean) => {
      if (cancelled || running.current) return;
      running.current = true;
      try {
        const settings = await loadSchedule();
        const lastRun = await readLastRun();
        if (!isRunDue(settings, lastRun, Date.now(), startup)) return;
        const shelf = await shelfStatus();
        if (shelf.state !== "ready") return;

        // すでに走っているジョブがあれば、そのまま任せる。待つのは worker が
        // 付いているものだけ - 一時停止や再接続待ちのまま放置された1件を
        // 「実行中」と数えると、以後の自動確認が永久に始まらなくなる。
        const jobs = await listUpdateJobsCommand();
        if (jobs.some((job) => isUpdateJobActive(job.status))) return;

        // サーバーが毎日確かめている取得元は任せる。同じ作品を二重に取りに行かない。
        const skipSources = await sourcesLeftToServer();
        const sources = SOURCES.filter((source) => !skipSources.includes(source));
        if (!sources.length) return;
        const listTargets = async () => (await listUpdateTargets<{ id: WatchId; source: string }>(null, true))
          .filter((target) => !skipSources.includes(target.source));

        let request: StartUpdateJobRequest;
        if (settings.groupId !== null) {
          // 範囲がグループなら、その中の止めていない対象だけ。グループが
          // 消えていたら走らせない - すべてへ広げると、絞った意味が無くなる。
          const [groups, targets] = await Promise.all([
            listWatchGroups(),
            listTargets(),
          ]);
          const group = groups.find((item) => item.id === settings.groupId);
          if (!group) {
            console.error("自動確認の範囲にした監視グループが見つかりません", settings.groupId);
            return;
          }
          const members = new Set(group.targetIds);
          const targetIds = targets.filter((target) => members.has(target.id)).map((target) => target.id);
          if (!targetIds.length) return;
          request = { scope: "targets", mode: settings.mode, targetIds, watchSaved: settings.watchSaved, newWorksOnly: settings.newWorksOnly };
        } else {
          // 監視対象も監視作品も無いなら、確認する意味がない。作品ごとの監視は
          // 作者・シリーズの登録と別なので、両方を確かめる。
          const [targets, ...watchedWorks] = await Promise.all([
            listTargets(),
            ...sources.map(async (provider) => (await shelfSearch(
              { text: "", versions: "current", mode: "words" },
              { sort: "saved", descending: true, limit: 1, after: null, filter: { watching: true, provider }, count: false },
            )).cards),
          ]);
          if (!targets.length && (settings.newWorksOnly || !watchedWorks.flat().length)) return;
          request = { scope: "all", mode: settings.mode, watchSaved: settings.watchSaved, newWorksOnly: settings.newWorksOnly };
        }

        const snapshot = await startUpdateJobCommand(request, skipSources);
        // ジョブを作れた時刻だけを記録する。開始前に保存すると、一時的な
        // IPC/DB失敗でも次の間隔まで確認を丸ごと飛ばしてしまう。
        await writeLastRun(Date.now());
        if (settings.notify) {
          await notify("更新の自動確認を開始しました", `対象 ${snapshot.totals}件`);
        }
      } catch (error) {
        // 自動実行の失敗で画面は止めないが、調査できるよう理由は残す。
        // lastRun は成功時しか更新しないため、次のtickで再試行される。
        console.error("更新の自動確認を開始できませんでした", error);
      } finally {
        running.current = false;
      }
    };

    const startupTimer = window.setTimeout(() => {
      void tick(true);
    }, STARTUP_DELAY_MS);
    const interval = window.setInterval(() => void tick(false), TICK_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(startupTimer);
      window.clearInterval(interval);
    };
  }, [enabled]);
}

/** 終わった一回のジョブを OS の通知で一度知らせる。 */
export function useUpdateJobNotifications(snapshot: UpdateJobSnapshot | null, enabled = isTauriRuntime()) {
  const announced = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || !snapshot || !isUpdateJobTerminal(snapshot.status)) return;
    if (announced.current === snapshot.jobId) return;
    announced.current = snapshot.jobId;
    void (async () => {
      const settings = await loadSchedule();
      if (!settings.notify) return;
      const title = snapshot.candidateCount
        ? `新しい候補が${snapshot.candidateCount}件あります`
        : "更新の確認が終わりました";
      await notify(title, describeResult(snapshot));
    })();
  }, [enabled, snapshot]);
}
