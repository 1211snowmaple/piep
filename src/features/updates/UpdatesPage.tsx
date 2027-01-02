import { MoreLink } from "@shared/ui/MoreLink";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ActionIcon, Badge, Button, Group, Loader, Paper, SegmentedControl, Select, Text, Tooltip } from "@mantine/core";
import { useForm } from "@mantine/form";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SHELF_SCOPE_LIMIT } from "@shared/updateJobLimits";
import { useAppSearchParams } from "@/app/router";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { DANGER_CONFIRM } from "@/components/DangerButton";
import { MotionTabs as Tabs } from "@/components/MotionTabs";
import { PageHeader } from "@/components/PageHeader";
import { PageStatus } from "@/components/PageStatus";
import { updateActivity } from "@/features/jobs/activityRows";
import { reportJobAction } from "@/features/jobs/operationJobs";
import { useShelfStatus } from "@/features/library/shelf";
import { errorMessage, formatNumber, dayTime } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { createWatchGroup, deleteUpdateTarget, deleteWatchGroup, listUpdateTargets, listWatchGroups, renameWatchGroup, setUpdateTargetEnabled, setWatchGroupMembers, upsertUpdateTarget } from "@/services/dbApi";
import { getIpc } from "@/services/ipc";
import { SHELF_WORK_ID } from "@/services/shelfApi";
import { clearFinishedUpdateJobsCommand, countDismissedUpdateCandidatesCommand, dismissUpdateCandidateCommand, listUpdateJobHeldItemStatesCommand, listUpdateJobItemStatesCommand, restoreDismissedUpdateCandidatesCommand, type UpdateJobScope } from "@/services/updateJobApi";
import type { UpdateTarget, WatchGroup, WatchId } from "@/types/library";
import { BrowserListShortcuts } from "./BrowserListShortcuts";
import { CandidatesPanel } from "./CandidatesPanel";
import { DeferredCandidatesPanel } from "./DeferredCandidatesPanel";
import { JobHistoryPanel } from "./JobHistoryPanel";
import { JobRunPanel } from "./JobRunPanel";
import { TargetsPanel, type GroupAction, type TargetAction } from "./WatchTargetsPanel";
import { isSavableCandidate, isSettledCandidateStatus } from "./updateCandidates";
import { parseUpdateCheckChoices, useUpdateCheckChoices } from "./updateCheckChoices";
import { invalidateAfterUpdateJob, isUpdateJobActive, isUpdateJobTerminal, useUpdateJobs, type UpdateJobSnapshot } from "./updateJobs";
import { UpdateProgressCard, updateStatusTitle } from "./UpdateProgressCard";
import { loadSchedule, saveSchedule, type UpdateScheduleSettings } from "./updateSchedule";
import { UpdateScheduleCard } from "./UpdateScheduleCard";
import { useUpdateJobNotifications } from "./useUpdateScheduler";

// 画面を開き直したときに外したチェックが戻らないよう、選択をジョブごとに覚える。
const candidateSelectionCache = new Map<string, { seen: Set<number>; selected: number[] }>();

/** `?work=` の作品。棚の作品の ID（UUID）だけを受け取る。 */
export function parseWorkId(value: string | null): string | null {
  return value && SHELF_WORK_ID.test(value) ? value.toLowerCase() : null;
}

const UPDATE_TABS = ["candidates", "deferred", "targets", "history", "schedule"];

export default function UpdatesPage() {
  const nativeNotifications = !getIpc().isPreview;
  const [searchParams, setSearchParams] = useAppSearchParams();
  const workId = parseWorkId(searchParams.get("work"));
  const queryClient = useQueryClient();
  const updateJobs = useUpdateJobs();
  const shelf = useShelfStatus(true);
  const shelfReady = shelf.data?.state === "ready";
  const { loadJobs } = updateJobs;
  useEffect(() => {
    if (shelfReady) void loadJobs().catch((error) => console.error("現在の確認の記録を読み直せません", error));
  }, [shelfReady, loadJobs]);
  const reloadJobs = () => reportJobAction(loadJobs(), "確認の記録を読み直せません");
  // 記録が無いと言ってよいのは、読み終えて無かったときだけ。
  const noJob = (empty: ReactNode) => updateJobs.loadError
    ? <ErrorState error={updateJobs.loadError} retry={reloadJobs} />
    : updateJobs.loading ? <LoadingState label="確認の記録を読み込んでいます" /> : empty;
  // 確認が終わったら OS の通知で知らせる。画面を見ていないときのための足。
  const { activeSnapshot, jobs } = updateJobs;
  useUpdateJobNotifications(activeSnapshot, nativeNotifications);
  const requestedTab = searchParams.get("tab");
  // 知らない名前では、どのタブも選ばれない空の画面になる。最初のタブへ戻す。
  const urlTab = requestedTab && UPDATE_TABS.includes(requestedTab) ? requestedTab : null;
  const [tab, setTab] = useState<string | null>(urlTab ?? "candidates");
  useEffect(() => setTab(urlTab ?? "candidates"), [urlTab]);
  const selectTab = (next: string | null) => {
    setTab(next);
    const params = new URLSearchParams(searchParams);
    if (next && next !== "candidates") params.set("tab", next);
    else params.delete("tab");
    params.delete("run");
    setSearchParams(params, { replace: true });
  };
  const showRun = (jobId: string | null) => {
    const params = new URLSearchParams(searchParams);
    params.set("tab", "history");
    if (jobId) params.set("run", jobId);
    else params.delete("run");
    setSearchParams(params);
  };
  const resultIsTerminal = Boolean(activeSnapshot && isUpdateJobTerminal(activeSnapshot.status));
  // 履歴から開いた一回。無ければ履歴の一覧を出す。
  const runId = tab === "history" ? searchParams.get("run") : null;
  const jobItems = useQuery({
    queryKey: ["update-job-items", activeSnapshot?.jobId, activeSnapshot?.finishedAt],
    queryFn: () => listUpdateJobItemStatesCommand(activeSnapshot!.jobId),
    enabled: resultIsTerminal && runId !== null,
    staleTime: Infinity,
  });
  const heldItems = useQuery({
    queryKey: ["update-job-held-items", activeSnapshot?.jobId, activeSnapshot?.heldCount],
    queryFn: () => listUpdateJobHeldItemStatesCommand(activeSnapshot!.jobId),
    enabled: runId !== null && !resultIsTerminal && (activeSnapshot?.heldCount ?? 0) > 0,
    staleTime: 0,
  });
  const resultItems = resultIsTerminal
    ? jobItems.data ?? null
    : (activeSnapshot?.heldCount ?? 0) > 0 ? heldItems.data ?? null : [];
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<number[]>([]);
  // 非表示にした候補は、この画面ではすぐ消す（次のジョブでは元から出てこない）。
  const [dismissedIds, setDismissedIds] = useState<number[]>([]);
  // 範囲・内容・処理方法は画面を離れても覚えておく。作品から開いたときの範囲は、その作品のためだけのもの。
  const [checkChoices, rememberCheckChoices] = useUpdateCheckChoices();
  const form = useForm({
    initialValues: { ...checkChoices, scope: workId ? "work" : checkChoices.scope } as { scope: string; mode: string; depth: string },
    onValuesChange: (values) => rememberCheckChoices(parseUpdateCheckChoices({ ...values, scope: workId ? checkChoices.scope : values.scope })),
  });
  // 一覧に出すのは「自分で選んだ作者・シリーズ」だけ。作品の監視は
  // 作品カードのトグルが持っていて、ここに混ぜると名前が並んで分かりにくい。
  const targets = useQuery({
    queryKey: ["update-targets"],
    queryFn: async () => (await listUpdateTargets<UpdateTarget>()).filter((target) => target.targetType === "author" || target.targetType === "series"),
  });
  // 自動確認と手動確認は同じ監視グループを使う。
  const groups = useQuery({ queryKey: ["watch-groups"], queryFn: listWatchGroups });
  const groupList = groups.data ?? [];
  // 覚えていたグループが消えていたら、すべてへ戻す。選べない値を出したままにしない。
  const scopeValue = form.values.scope;
  const setFormField = form.setFieldValue;
  useEffect(() => {
    if (groups.data && scopeValue.startsWith("group:") && !groups.data.some((group) => `group:${group.id}` === scopeValue)) setFormField("scope", "all");
  }, [groups.data, scopeValue, setFormField]);
  /** グループの中で、止めていない対象。確認に送るのはこれだけ。 */
  const enabledMembers = (group: WatchGroup) => {
    const enabled = new Set((targets.data ?? []).filter((target) => target.enabled).map((target) => target.id));
    return group.targetIds.filter((id) => enabled.has(id));
  };
  // 状態を取り直しても、利用者が外したチェックは戻さない。
  // ジョブの初回だけ選択を作り、確認中に見つかった候補をその後で足す。
  const visibleSelectionJob = useRef<string | null>(null);
  useEffect(() => {
    if (!activeSnapshot) return;
    const isNewJob = visibleSelectionJob.current !== activeSnapshot.jobId;
    visibleSelectionJob.current = activeSnapshot.jobId;
    let remembered = candidateSelectionCache.get(activeSnapshot.jobId);
    if (!remembered) {
      remembered = { seen: new Set(), selected: [] };
      candidateSelectionCache.set(activeSnapshot.jobId, remembered);
    }
    const eligible = new Set(activeSnapshot.candidates.filter((item) => isSavableCandidate(item, activeSnapshot.status === "paused")).map((item) => item.id));
    const fresh = activeSnapshot.candidates.filter((item) => item.selected && eligible.has(item.id) && !remembered.seen.has(item.id)).map((item) => item.id);
    eligible.forEach((id) => remembered.seen.add(id));
    if (fresh.length) remembered.selected = [...new Set([...remembered.selected, ...fresh])];
    if (isNewJob || fresh.length) setSelectedCandidateIds(remembered.selected);
  }, [activeSnapshot]);

  const changeCandidateSelection = (update: (current: number[]) => number[]) => {
    const jobId = activeSnapshot?.jobId;
    if (!jobId) return;
    const remembered = candidateSelectionCache.get(jobId);
    if (!remembered) return;
    remembered.selected = update(remembered.selected);
    setSelectedCandidateIds(remembered.selected);
  };

  const allowQueuedSelection = activeSnapshot?.status === "paused";
  const selectableCandidateIds = activeSnapshot?.candidates.filter((item) => isSavableCandidate(item, allowQueuedSelection) && !dismissedIds.includes(item.id)).map((item) => item.id) ?? [];
  const selectableCandidateIdSet = new Set(selectableCandidateIds);
  const selectedSavableIds = selectedCandidateIds.filter((id) => selectableCandidateIdSet.has(id));
  const selectedSavableIdSet = new Set(selectedSavableIds);

  const startMutation = useMutation({
    // `targetIds` は監視対象の一覧やグループから来た確認。その作者・シリーズだけを見る。
    mutationFn: async (values: { scope: string; mode: string; depth: string; targetIds?: WatchId[] }) => {
      const group = values.scope.startsWith("group:") ? groupList.find((item) => `group:${item.id}` === values.scope) : null;
      if (values.scope.startsWith("group:") && !group) throw new Error("選んだ監視グループが見つかりません");
      const targetIds = values.targetIds ?? (group ? enabledMembers(group) : null);
      if (targetIds && !targetIds.length) throw new Error(group ? `「${group.name}」に確認できる監視対象がありません（停止中の対象は確認しません）` : "確認できる監視対象がありません");
      // お気に入り・読みかけの棚は、棚が自分の範囲で作品を選ぶ。
      const shelfScope = values.scope === "favorite" || values.scope === "reading";
      const schedule = await loadSchedule();
      await updateJobs.start({
        scope: (targetIds ? "targets" : values.scope) as UpdateJobScope,
        mode: values.mode as "check_only" | "auto_save",
        workIds: workId && !targetIds ? [workId] : null,
        targetIds,
        watchSaved: schedule.watchSaved,
        newWorksOnly: values.depth === "new" && values.scope !== "work" && !shelfScope && !workId,
      });
      await updateJobs.loadJobs();
    },
    onError: (error) => notifications.show({ color: "red", title: "確認を開始できません", message: errorMessage(error) }),
  });
  // チェックを外すのは「今は選ばない」。二度と出したくない、は別の操作にする。
  const dismissMutation = useMutation({
    mutationFn: async (candidate: UpdateJobSnapshot["candidates"][number]) => {
      await dismissUpdateCandidateCommand(candidate.source, candidate.sourceId, true);
      return candidate;
    },
    onSuccess: (candidate) => {
      setDismissedIds((current) => [...new Set([...current, candidate.id])]);
      changeCandidateSelection((current) => current.filter((id) => id !== candidate.id));
      queryClient.invalidateQueries({ queryKey: ["dismissed-candidates"] });
      invalidateAfterUpdateJob(queryClient);
      notifications.show({
        color: "gray",
        title: "候補から外しました",
        message: (
          <Group gap="sm" wrap="nowrap">
            <Text size="sm" className="line-clamp-1" style={{ flex: 1, minWidth: 0 }}>{candidate.title}</Text>
            {/* 取り消しは題より優先する。長い題に押されると「元に戻…」になってしまう。 */}
            <Button size="compact-xs" variant="default" style={{ flex: "none" }} onClick={() => undismissMutation.mutate(candidate)}>元に戻す</Button>
          </Group>
        ),
      });
    },
    onError: (error) => notifications.show({ color: "red", title: "候補を非表示にできません", message: errorMessage(error) }),
  });
  const undismissMutation = useMutation({
    mutationFn: async (candidate: UpdateJobSnapshot["candidates"][number]) => {
      await dismissUpdateCandidateCommand(candidate.source, candidate.sourceId, false);
      return candidate;
    },
    onSuccess: (candidate) => {
      setDismissedIds((current) => current.filter((id) => id !== candidate.id));
      queryClient.invalidateQueries({ queryKey: ["dismissed-candidates"] });
      invalidateAfterUpdateJob(queryClient);
    },
  });
  const dismissedCount = useQuery({
    queryKey: ["dismissed-candidates"],
    queryFn: countDismissedUpdateCandidatesCommand,
  });
  const restoreDismissedMutation = useMutation({
    mutationFn: restoreDismissedUpdateCandidatesCommand,
    onSuccess: (restored) => {
      setDismissedIds([]);
      queryClient.invalidateQueries({ queryKey: ["dismissed-candidates"] });
      invalidateAfterUpdateJob(queryClient);
      notifications.show({ color: "piep", title: "非表示を解除しました", message: `${formatNumber(restored)}作品を戻しました。監視対象に入っている作品は、次の確認で候補に並びます。` });
    },
  });

  /**
   * 履歴は残すためのものだが、消せないままでは溜まる一方になる。
   * 走っているジョブは消さない - 消してしまえば、進んでいるものの行き先が
   * 画面から無くなる。
   */
  const clearJobMutation = useMutation({
    mutationFn: async (jobId: string) => {
      await updateJobs.clear(jobId);
      await updateJobs.loadJobs();
    },
    onError: (error) => notifications.show({ color: "red", title: "履歴を削除できません", message: errorMessage(error) }),
  });
  const clearFinishedJobsMutation = useMutation({
    mutationFn: async () => {
      const removed = await clearFinishedUpdateJobsCommand();
      await updateJobs.loadJobs();
      return removed;
    },
    onSuccess: (removed) => notifications.show({ color: "gray", title: "履歴を削除しました", message: `${formatNumber(removed ?? 0)}件を削除しました` }),
    onError: (error) => notifications.show({ color: "red", title: "履歴を削除できません", message: errorMessage(error) }),
  });
  const confirmClearJob = (jobId: string) => modals.openConfirmModal({
    title: "この履歴を削除しますか？",
    children: <Text size="sm">この回の記録と候補の一覧を削除します。元に戻せません。保存した作品は削除されません。</Text>,
    labels: { confirm: "履歴を削除", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => clearJobMutation.mutate(jobId),
  });
  const confirmClearFinishedJobs = () => modals.openConfirmModal({
    title: "終わった履歴をすべて削除しますか？",
    children: <Text size="sm">終わった確認と保存の記録・候補の一覧を、ここに並んでいない古い物も含めて削除します。元に戻せません。保存した作品は削除されません。進行中の物は残ります。</Text>,
    labels: { confirm: "履歴を削除", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => clearFinishedJobsMutation.mutate(),
  });

  const saveCandidatesMutation = useMutation({
    mutationFn: async (candidateIds: number[]) => {
      if (!activeSnapshot) return;
      await updateJobs.saveCandidates(activeSnapshot.jobId, candidateIds);
    },
    onSuccess: (_result, candidateIds) => notifications.show({ color: "green", title: "保存を開始しました", message: `${formatNumber(candidateIds.length)}作品を保存します` }),
    onError: (error) => notifications.show({ color: "red", title: "候補を保存できません", message: errorMessage(error) }),
  });
  const targetMutation = useMutation({
    mutationFn: async (input: TargetAction) => {
      if (input.action === "add" && input.values) {
        await upsertUpdateTarget({ ...input.values, enabled: true, metadataJson: null });
        // グループを開いたまま足したなら、そのグループにも入れる。
        if (input.groupId !== undefined) {
          const added = (await listUpdateTargets<UpdateTarget>(input.values.targetType, false))
            .find((target) => target.source === input.values?.source && target.sourceKey === input.values?.sourceKey.trim());
          if (added) await setWatchGroupMembers(input.groupId, [added.id], true);
        }
      }
      if (input.action === "toggle" && input.target) await setUpdateTargetEnabled(input.target.targetType, input.target.source, input.target.sourceKey, Boolean(input.enabled));
      if (input.action === "delete" && input.target) await deleteUpdateTarget(input.target.targetType, input.target.source, input.target.sourceKey);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["update-targets"] });
      queryClient.invalidateQueries({ queryKey: ["watch-groups"] });
    },
    onError: (error, input) => {
      // 追加の窓から来たものは、その欄が理由を出す。
      if (input.action !== "add") notifications.show({ color: "red", title: "監視対象を変更できません", message: errorMessage(error) });
    },
  });
  const bulkEnableMutation = useMutation({
    mutationFn: async ({ targets: chosen, enabled }: { targets: UpdateTarget[]; enabled: boolean }) => {
      let changed = 0;
      try {
        for (const target of chosen) {
          await setUpdateTargetEnabled(target.targetType, target.source, target.sourceKey, enabled);
          changed += 1;
        }
      } catch (error) {
        // 途中まで変えた分は戻さないので、どこまで進んだかを必ず伝える。
        throw new Error(`${formatNumber(chosen.length)}件のうち${formatNumber(changed)}件を変えたところで止まりました。${errorMessage(error)}`);
      }
      return changed;
    },
    onSuccess: (count, { enabled }) => notifications.show({ color: "gray", message: `${formatNumber(count)}件の監視を${enabled ? "再開しました" : "停止しました"}` }),
    onError: (error) => notifications.show({ color: "red", title: "監視対象を変更できません", message: errorMessage(error) }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["update-targets"] }),
  });
  const groupMutation = useMutation({
    // 作ったグループの ID か、入れた・外した件数。
    mutationFn: async (input: GroupAction): Promise<WatchId | number | null> => {
      if (input.action === "create") {
        const id = await createWatchGroup(input.name);
        if (input.addTargetIds?.length) await setWatchGroupMembers(id, input.addTargetIds, true);
        return id;
      }
      if (input.action === "rename") await renameWatchGroup(input.group.id, input.name);
      if (input.action === "delete") {
        await deleteWatchGroup(input.group.id);
        // 自動確認の範囲だったなら、すべてへ戻す。消えたグループを指したままだと、
        // 自動確認が黙って止まる。
        const current = await loadSchedule();
        if (input.group.id === current.groupId) {
          await saveSchedule({ ...current, groupId: null });
          setScheduleRevision((value) => value + 1);
        }
        if (form.values.scope === `group:${input.group.id}`) form.setFieldValue("scope", "all");
      }
      if (input.action === "members") return setWatchGroupMembers(input.group.id, input.targetIds, input.add);
      return null;
    },
    onSuccess: (result, input) => {
      queryClient.invalidateQueries({ queryKey: ["watch-groups"] });
      queryClient.invalidateQueries({ queryKey: ["update-targets"] });
      if (input.action === "members") {
        const changed = Number(result ?? 0);
        const skipped = input.targetIds.length - changed;
        notifications.show({
          color: "gray",
          message: input.add
            ? `「${input.group.name}」に${formatNumber(changed)}件を入れました${skipped > 0 ? `（${formatNumber(skipped)}件は入っていました）` : ""}`
            : `「${input.group.name}」から${formatNumber(changed)}件を外しました`,
        });
      }
      if (input.action === "create" && input.addTargetIds?.length) notifications.show({ color: "gray", message: `「${input.name.trim()}」を作成し、${formatNumber(input.addTargetIds.length)}件を入れました` });
    },
    onError: (error, input) => {
      // 名前の入力欄から来たものは、その欄が理由を出す。
      if (input.action === "create" || input.action === "rename") return;
      notifications.show({ color: "red", title: "監視グループを変更できません", message: errorMessage(error) });
    },
  });
  const checkTargets = (targetIds: WatchId[], label: string) => startMutation.mutate(
    { scope: "targets", mode: form.values.mode, depth: form.values.depth, targetIds },
    { onSuccess: () => notifications.show({ color: "piep", title: "確認を開始しました", message: `${label}の${formatNumber(targetIds.length)}件を確認します` }) },
  );
  // 自動確認は「いまどうなっているか」だけを一行で名乗る。設定そのものは
  // タブの中にあり、変えたらこの一行も追いつく。
  const [scheduleRevision, setScheduleRevision] = useState(0);
  const schedule = useQuery({
    queryKey: ["update-schedule", scheduleRevision],
    queryFn: () => loadSchedule(),
    staleTime: 0,
  });
  const scheduleSummary = describeSchedule(schedule.data, groups.data);
  const shelfScope = form.values.scope === "favorite" || form.values.scope === "reading";
  const worksOnlyScope = Boolean(workId) || form.values.scope === "work" || shelfScope;
  const newWorksDepth = !worksOnlyScope && form.values.depth === "new";
  // 残りの数。タブの脇に出るのは、これから決めるものの件数でなければならない。
  const openCandidateCount = (activeSnapshot?.candidates ?? [])
    .filter((candidate) => !dismissedIds.includes(candidate.id) && candidate.status !== "held" && !isSettledCandidateStatus(candidate.status)).length;
  const status = activeSnapshot?.status;
  const running = status !== undefined && isUpdateJobActive(status);
  // 一時停止と再接続待ちは、どちらも「止まっていて、押せば続きから動く」。
  // 再接続が要るほうにだけボタンが無いと、連携し直しても戻る道が無くなる。
  const stalled = status === "paused" || status === "auth_required";
  const activeSummary = jobs.find((job) => job.jobId === activeSnapshot?.jobId);
  const runLink = activeSnapshot && !runId && <MoreLink onClick={() => showRun(activeSnapshot.jobId)}>この回の詳細</MoreLink>;
  // 履歴の詳細は、選んだ回を読み終えてから出す。別の回の中身を、その回の物として見せない。
  const run = runId !== null && activeSnapshot?.jobId === runId ? activeSnapshot : null;
  const { selectJob } = updateJobs;
  const activeJobId = activeSnapshot?.jobId;
  useEffect(() => {
    if (runId === null || runId === activeJobId) return;
    void selectJob(runId).catch((error) => {
      notifications.show({ color: "red", title: "履歴を開けません", message: errorMessage(error) });
      setSearchParams(new URLSearchParams({ tab: "history" }), { replace: true });
    });
    // 開いた回だけを読む。進行の知らせのたびに選び直さない。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, shelfReady]);

  return (
    <div className="page page--contained updates-page">
      <PageHeader title="新作・改稿" actions={<BrowserListShortcuts />} />
      <UpdatesStatus
        job={activeSnapshot ?? null}
        loading={Boolean(updateJobs.loading)}
        failed={Boolean(updateJobs.loadError)}
        links={activeSnapshot && resultIsTerminal && <>
          {(activeSnapshot.status === "failed" || activeSnapshot.status === "canceled") && <Button size="xs" variant="default" onClick={() => reportJobAction(updateJobs.resume(activeSnapshot.jobId, true), "再試行できません")}>失敗分を再試行</Button>}
          {runLink}
        </>}
      />

      {/* 毎回触るものだけを一列に置く。自動確認は数か月に一度しか触らない
          設定なので、いまどうなっているかだけ名乗って、変更は開いたときに。
          触る頻度が3桁違うものを同じ重さで並べていたころは、左の柱が画面
          より長くなっていた。 */}
      <Paper className="updates-toolbar" p="sm" withBorder>
        {/* 作者のページから始めた確認でも、ここには次回の設定が出ている。
            動いている確認の対象と読み違えないよう、動いているあいだは名乗る。 */}
        {(running || stalled) && <Text size="xs" c="dimmed" mb={6}>次に始める確認の設定</Text>}
        {/* 毎回触るものを一列に収める。折り返すと、右端の開始ボタンの居場所が幅で変わる。
            説明は常に出さず、知りたくなったときに ? で開く。実際に効いた瞬間は下の
            進捗カードが名乗る。 */}
        <Group className="updates-toolbar__row" gap="sm" wrap="nowrap">
          <Select
            className="updates-toolbar__scope"
            aria-label="確認する対象"
            data={[
              { value: "all", label: "すべての監視対象" }, { value: "work", label: "監視中の作品" }, { value: "author", label: "作者" }, { value: "series", label: "シリーズ" },
              { value: "favorite", label: `お気に入りの作品（最大${SHELF_SCOPE_LIMIT}作品）` }, { value: "reading", label: `読みかけの作品（最大${SHELF_SCOPE_LIMIT}作品）` },
              ...(groupList.length ? [{ group: "監視グループ", items: groupList.map((group) => ({ value: `group:${group.id}`, label: `${group.name}（${formatNumber(enabledMembers(group).length)}件）` })) }] : []),
            ]}
            allowDeselect={false}
            disabled={Boolean(workId)}
            {...form.getInputProps("scope")}
          />
          {/* 作品が対象のときは、その作品の改稿を見るほかにすることがない。 */}
          <SegmentedControl style={{ flexShrink: 0 }} aria-label="確認する内容" data={[{ value: "new", label: "新作だけ" }, { value: "full", label: "改稿も" }]} disabled={worksOnlyScope} value={worksOnlyScope ? "full" : form.values.depth} onChange={(value) => form.setFieldValue("depth", value)} />
          <SegmentedControl style={{ flexShrink: 0 }} aria-label="見つけた作品" data={[{ value: "check_only", label: "確認のみ" }, { value: "auto_save", label: "確認して保存" }]} {...form.getInputProps("mode")} />
          <Tooltip
            multiline
            w={280}
            label={newWorksDepth
              ? "作者とシリーズごとに一覧を1回見て、新しい作品だけを探します。改稿と、作品ごとの監視は確認しません。取得元への確認は1.5秒以上あけます。取得エラーが続くと間隔を延ばして一時停止します。"
              : "取得元への確認は1件ずつ2秒以上あけます。取得エラーが続くと間隔を延ばして一時停止します。取得制限では分単位で待って再試行します。pixiv 側の表示設定で一覧から省かれた作品は個別に確認します。"}
          >
            <ActionIcon variant="subtle" color="gray" size="md" aria-label="確認の進め方について">
              <Icons.help size={IconSize.menu} />
            </ActionIcon>
          </Tooltip>
          <Group gap="xs" wrap="nowrap" ml="auto" style={{ flexShrink: 0 }}>
            <Tooltip label={`自動確認：${scheduleSummary}。押すと変更できます`}>
              <Button className="updates-toolbar__schedule" variant="subtle" color="gray" leftSection={<Icons.publishedDate size={IconSize.menu} />} aria-label={`自動確認：${scheduleSummary}を変更`} onClick={() => selectTab("schedule")}>
                <span className="updates-toolbar__schedule-label">自動確認：{scheduleSummary}</span>
              </Button>
            </Tooltip>
            <Button leftSection={<Icons.checkNow size={IconSize.menu} />} disabled={running} loading={startMutation.isPending} onClick={() => form.onSubmit((values) => startMutation.mutate(values))()}>確認を開始</Button>
          </Group>
        </Group>
        {/* 選んだときだけ必要な注意は、列を崩さず下に出す。 */}
        {(workId || shelfScope) && (
          <Group gap="xs" mt={6} wrap="wrap">
            {workId && <Badge variant="light" color="gray">開いていた作品だけを確認します</Badge>}
            {shelfScope && (
              <Text size="xs" c="dimmed" role="status">
                最大{SHELF_SCOPE_LIMIT}作品を確認します。それより多い分は含まれません。
              </Text>
            )}
          </Group>
        )}
      </Paper>

      {activeSnapshot && !resultIsTerminal && <UpdateProgressCard job={activeSnapshot} summary={activeSummary} updateJobs={updateJobs} details={runLink} />}

      <Tabs value={tab} onChange={selectTab} mt="lg">
        {/* 数は、これから決める物がある時だけ出す。0 は何も言っていない。 */}
        <Tabs.List>
          <Tabs.Tab value="candidates"><span className="library-tab">候補{openCandidateCount > 0 && <span className="library-tab__count">{formatNumber(openCandidateCount)}</span>}</span></Tabs.Tab>
          <Tabs.Tab value="deferred">保留</Tabs.Tab>
          <Tabs.Tab value="targets">監視対象</Tabs.Tab>
          <Tabs.Tab value="history">履歴</Tabs.Tab>
          <Tabs.Tab value="schedule">自動確認</Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel value="candidates" pt="lg">
          {activeSnapshot && (activeSnapshot.heldCount ?? 0) > 0 && (
            <div className="update-run__note">
              <Text size="sm" c="dimmed">この回で{formatNumber(activeSnapshot.heldCount)}作品が保留になりました。</Text>
              <Button size="xs" variant="default" onClick={() => showRun(activeSnapshot.jobId)}>理由を見る</Button>
            </div>
          )}
          {activeSnapshot ? (
            <CandidatesPanel
              key={activeSnapshot.jobId}
              candidates={activeSnapshot.candidates.filter((candidate) => !dismissedIds.includes(candidate.id) && candidate.status !== "held")}
              selectedIds={selectedSavableIdSet}
              selectableIds={selectableCandidateIds}
              running={running}
              saving={saveCandidatesMutation.isPending}
              allowQueuedSelection={allowQueuedSelection}
              hasMore={Boolean(activeSnapshot.nextCandidateCursor) || activeSnapshot.candidateCount > activeSnapshot.candidates.length}
              jobActive={running || stalled}
              onSelect={(ids, checked) => changeCandidateSelection((current) => checked ? [...new Set([...current, ...ids])] : current.filter((id) => !ids.includes(id)))}
              onClearSelection={() => changeCandidateSelection(() => [])}
              onSave={() => saveCandidatesMutation.mutate(selectedSavableIds)}
              onLoadMore={() => updateJobs.loadMoreCandidates()}
              onDismiss={(candidate) => dismissMutation.mutate(candidate)}
            />
          ) : noJob(<EmptyState icon={Icons.versionHistory} title="まだ確認していません" description="上の対象と内容を選んで「確認を開始」を押すと、見つかった作品が並びます。" />)}
        </Tabs.Panel>

        <Tabs.Panel value="deferred" pt="lg">
          {(dismissedCount.data ?? 0) > 0 && (
            <div className="update-run__note">
              <Text size="sm" c="dimmed">候補から外した{formatNumber(dismissedCount.data)}作品も、ここに並びます。</Text>
              <Button size="xs" variant="default" loading={restoreDismissedMutation.isPending} onClick={() => restoreDismissedMutation.mutate()}>外した作品をすべて戻す</Button>
            </div>
          )}
          <DeferredCandidatesPanel onRechecked={(jobId) => { void updateJobs.selectJob(jobId); selectTab("candidates"); }} />
        </Tabs.Panel>

        <Tabs.Panel value="targets" pt="lg">
          <TargetsPanel
            targets={targets.data ?? []}
            groups={groupList}
            loading={targets.isLoading}
            error={targets.error}
            retry={() => targets.refetch()}
            mutation={targetMutation}
            groupMutation={groupMutation}
            onSetEnabled={(chosen, enabled) => bulkEnableMutation.mutate({ targets: chosen, enabled })}
            onCheck={checkTargets}
            checkDisabled={running || startMutation.isPending || Boolean(workId)}
          />
        </Tabs.Panel>

        <Tabs.Panel value="history" pt="lg">
          {runId !== null ? (
            run ? (
              <JobRunPanel
                key={run.jobId}
                job={run}
                summary={activeSummary}
                items={resultItems}
                loading={resultIsTerminal ? jobItems.isLoading : heldItems.isLoading}
                error={resultIsTerminal ? jobItems.error : heldItems.error}
                onRetry={() => void (resultIsTerminal ? jobItems.refetch() : heldItems.refetch())}
                onBack={() => showRun(null)}
                onShowDeferred={() => selectTab("deferred")}
                onOlderLogs={() => updateJobs.loadOlderLogs()}
              />
            ) : <LoadingState label="この回の記録を読み込んでいます" />
          ) : jobs.length ? (
            <JobHistoryPanel
              jobs={jobs}
              clearingAll={clearFinishedJobsMutation.isPending}
              clearingJobId={clearJobMutation.isPending ? (clearJobMutation.variables ?? null) : null}
              onSelect={showRun}
              onClear={confirmClearJob}
              onClearFinished={confirmClearFinishedJobs}
            />
          ) : noJob(<EmptyState icon={Icons.versionHistory} title="履歴はまだありません" description="確認や保存を始めると、結果がここに残ります。" />)}
        </Tabs.Panel>

        <Tabs.Panel value="schedule" pt="lg">
          <UpdateScheduleCard groups={groups.data} onChanged={() => setScheduleRevision((value) => value + 1)} />
        </Tabs.Panel>
      </Tabs>
    </div>
  );
}

/** 自動確認の状態を一行で。設定画面を開かなくても、いまの約束が読める。 */
function describeSchedule(schedule: UpdateScheduleSettings | undefined, groups: WatchGroup[] | undefined): string {
  if (!schedule) return "…";
  const mode = `${schedule.newWorksOnly ? "新作だけ" : ""}${schedule.mode === "auto_save" ? "確認して保存" : schedule.newWorksOnly ? "を確認" : "確認のみ"}`;
  const when: string[] = [];
  if (schedule.onStartup) when.push("起動時");
  if (schedule.intervalHours > 0) when.push(`${schedule.intervalHours}時間ごと`);
  if (!when.length) return "オフ";
  if (schedule.groupId === null) return `${when.join("・")}・${mode}`;
  if (!groups) return "…";
  const group = groups.find((item) => item.id === schedule.groupId);
  return group ? `${when.join("・")}・「${group.name}」を${mode}` : "グループが見つからず停止中";
}

/** 題の下の一行。いまの確認か、前の確認がどうなったかを言う。 */
function UpdatesStatus({ job, loading, failed, links }: { job: UpdateJobSnapshot | null; loading: boolean; failed: boolean; links?: ReactNode }) {
  if (!job && failed) return <PageStatus tone="bad" icon={<Icons.error size={IconSize.action} />} title="確認の記録を読み込めませんでした" />;
  if (!job) return <PageStatus title={loading ? "確認の記録を読み込んでいます" : "まだ確認していません"} />;
  const view = updateActivity(job);
  const title = updateStatusTitle(job.status, job.newWorksOnly);
  if (view.active) return <PageStatus tone={view.tone === "warn" ? "warn" : undefined} icon={view.tone === "warn" ? <Icons.pause size={IconSize.action} /> : <Loader size={16} aria-hidden />} title={title} />;
  const tone = view.tone === "bad" ? "bad" : view.tone === "warn" ? "warn" : view.tone === "ok" ? "ok" : undefined;
  return (
    <PageStatus
      tone={tone}
      icon={tone === "bad" ? <Icons.error size={IconSize.action} /> : tone === "warn" ? <Icons.warning size={IconSize.action} /> : tone === "ok" ? <Icons.confirm size={IconSize.action} /> : <Icons.info size={IconSize.action} />}
      title={job.mode === "save" && job.status === "completed" ? "候補の保存が終わりました" : title}
      sub={[dayTime(job.finishedAt ?? job.updatedAt), ...view.facts].join("・")}
      links={links}
    />
  );
}
