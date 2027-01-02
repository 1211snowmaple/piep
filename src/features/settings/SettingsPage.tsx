import { useEffect, useRef } from "react";
import { Stack, Text, useMantineColorScheme } from "@mantine/core";
import { useForm, isNotEmpty } from "@mantine/form";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAppNavigate, useAppSearchParams } from "@/app/router";
import { ErrorState, LoadingState } from "@/components/AsyncState";
import { DANGER_CONFIRM } from "@/components/DangerButton";
import { RuntimeNotice } from "@/components/RuntimeNotice";
import DiagnosticsPage from "@/features/diagnostics/DiagnosticsPage";
import { reportJobAction, requestOperationCancel, startOperation, useOperationJobs, type OperationController } from "@/features/jobs/operationJobs";
import { useShelfStatus } from "@/features/library/shelf";
import { invalidateWorkSetViews } from "@/features/library/workSetInvalidation";
import { trackManualRebuild, useSearchIndexProgress } from "@/features/search/searchIndexProgress";
import { transitionContent } from "@/lib/contentTransition";
import { errorMessage, formatNumber } from "@/lib/format";
import { Icons } from "@/lib/icons";
import { getProvider } from "@/lib/providers";
import { activateAccount, clearUnreadableAccounts, connectFanboxSession, connectPixivToken, disconnectAccount, getConnectionStatus, loginFanboxWebview, loginPixivWebview, type ConnectedAccount } from "@/services/authApi";
import { getSearchIndexStatus } from "@/services/dbApi";
import { getIpc } from "@/services/ipc";
import { cancelSearchRebuildIndex, startSearchRebuildIndex, type SearchRebuildProgress } from "@/services/searchApi";
import { shelfReimportFolders, shelfRestoreState } from "@/services/shelfBackupApi";
import { shelfDashboard } from "@/services/shelfHealthApi";
import { AboutSection } from "./AboutSection";
import { AdvancedSection } from "./AdvancedSection";
import { AppearanceSection, ListOverridesSection } from "./AppearanceSection";
import { AssistSection } from "./AssistSection";
import { ConnectionsSection, type ConnectionInput, type ConnectionSource } from "./ConnectionsSection";
import { LibrarySection } from "./LibrarySection";
import { SearchSection } from "./SearchSection";
import { ServerSection } from "./ServerSection";
import { SettingsNavigation } from "./SettingsNavigation";

/**
 * 設定の区画。
 *
 * 型と一覧を別々に書くと、片方だけ足したときに**押しても何も起きない項目**が
 * できる（実際に「コレクションの名前」がそうなった）。区画は URL に載るので、
 * 一覧に無い値は弾かれて既定へ戻る — 押した本人には理由が見えない。
 * 一覧から型を導いて、ずれようがなくする。
 */
const SECTIONS = [
  "connections",
  "library",
  "server",
  "search",
  "assist",
  "diagnostics",
  "advanced",
  "appearance",
  "about",
] as const;
type Section = (typeof SECTIONS)[number];
function isSection(value: string | null): value is Section {
  return value !== null && (SECTIONS as readonly string[]).includes(value);
}
const CONNECTION_MUTATION_KEY = ["change-connection"];

/**
 * 手で始めた作り直しが終わったときの始末。**画面の外に置く。**
 *
 * 設定画面を離れていても、履歴は閉じ、結果は伝える。ここが画面の中にあった
 * ころは、離れた瞬間に結び付けが切れて履歴が途中で固まっていた。
 */
function settleManualRebuild(progress: SearchRebuildProgress) {
  if (progress.status === "failed") {
    const message = progress.error || "検索データを作り直せませんでした";
    notifications.show({ color: "red", title: "検索データを作り直せませんでした", message });
    return;
  }
  if (progress.status === "canceled") {
    notifications.show({ color: "gray", message: "作り直しを中止しました。次は続きから始めます" });
    return;
  }
  const failed = progress.failed ?? 0;
  const summary = `${formatNumber(progress.processed ?? 0)}作品を検索に反映しました${failed ? `（${formatNumber(failed)}作品は読み込めずスキップしました）` : ""}`;
  notifications.show({ color: failed ? "yellow" : "green", title: "検索データを作り直しました", message: summary });
}

export default function SettingsPage() {
  const nativeActions = !getIpc().isPreview;
  const [searchParams] = useAppSearchParams();
  const navigate = useAppNavigate();
  const requestedSection = searchParams.get("section");
  // state に写さず URL から導く。設定を開いたままでもヘッダーの「piepについて」で節が
  // 切り替わり、履歴のボタンで節の間を移れる。
  const section: Section = isSection(requestedSection) ? requestedSection : "connections";
  // 「一覧ごとの設定」は「表示と操作」の中の面。戻るボタンで戻れるよう、これも URL に載せる。
  const listOverrides = section === "appearance" && searchParams.get("view") === "lists";
  const setSection = (next: Section) => {
    const params = new URLSearchParams(searchParams);
    if (next === "connections") params.delete("section"); else params.set("section", next);
    params.delete("view");
    if (next === section && !listOverrides) return;
    transitionContent(() => navigate(`/settings${params.size ? `?${params}` : ""}`, { scroll: "top" }), {
      content: () => document.querySelector<HTMLElement>(".settings-content"),
    });
  };
  const queryClient = useQueryClient();
  const operations = useOperationJobs();
  const libraryOperationRunning = operations.some((job) =>
    (job.kind === "backup" || job.kind === "maintenance" || job.kind === "restore") &&
    (job.status === "queued" || job.status === "running" || job.status === "canceling"),
  );
  // このページが始めた実行だけを追うのではなく、共有の store から読む。アプリは起動時に
  // 自分で索引を追いつかせるので、この画面はその実行も見せる必要がある。
  const rebuild = useSearchIndexProgress();
  const rebuildOperationRef = useRef<OperationController | null>(null);
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const auth = useQuery({
    queryKey: ["settings-auth"],
    queryFn: getConnectionStatus,
  });
  // 数と保存先は棚のもの。
  const shelfStatus = useShelfStatus(true);
  const stats = useQuery({ queryKey: ["stats"], queryFn: () => shelfDashboard().then((summary) => summary.stats) });
  const shelfPath = shelfStatus.data && "path" in shelfStatus.data ? shelfStatus.data.path : null;
  const index = useQuery({ queryKey: ["search-index-status"], queryFn: getSearchIndexStatus });
  const pixivForm = useForm({ initialValues: { token: "" }, validate: { token: isNotEmpty("リフレッシュトークンを入力してください") } });
  const fanboxForm = useForm({ initialValues: { session: "", userAgent: "Mozilla/5.0" }, validate: { session: isNotEmpty("FANBOXSESSIDを入力してください") } });
  const connectionPending = useIsMutating({ mutationKey: CONNECTION_MUTATION_KEY }) > 0;
  const connectionMutation = useMutation({
    mutationKey: CONNECTION_MUTATION_KEY,
    mutationFn: async (input: ConnectionInput) => {
      if (!nativeActions) throw new Error("接続はデスクトップアプリで利用できます");
      switch (input.mode) {
        case "clear": return clearUnreadableAccounts(input.source);
        case "disconnect": return disconnectAccount(input.source, input.key);
        case "activate": return activateAccount(input.source, input.key);
        case "web": return input.source === "pixiv" ? loginPixivWebview() : loginFanboxWebview();
        case "manual": return input.source === "pixiv"
          ? connectPixivToken(input.values.token)
          : connectFanboxSession(input.values.session, input.values.userAgent || "Mozilla/5.0");
      }
    },
    onSuccess: async (status, input) => {
      await queryClient.cancelQueries({ queryKey: ["settings-auth"] });
      queryClient.setQueryData(["settings-auth"], status);
      queryClient.invalidateQueries({ queryKey: ["auth-status"] });
      if (input.mode === "web" || input.mode === "manual") {
        notifications.show({ color: "green", title: "接続しました", message: getProvider(input.source).label });
        if (input.source === "pixiv") pixivForm.reset(); else fanboxForm.reset();
      }
    },
    onError: (error, input) => {
      queryClient.invalidateQueries({ queryKey: ["settings-auth"] });
      queryClient.invalidateQueries({ queryKey: ["auth-status"] });
      const title = {
        clear: "接続一覧を削除できません",
        disconnect: "接続を解除できません",
        activate: "アカウントを切り替えられません",
        web: "接続できません",
        manual: "接続できません",
      }[input.mode];
      notifications.show({ color: "red", title, message: errorMessage(error) });
    },
  });
  const changeConnection = (input: ConnectionInput) => {
    if (queryClient.isMutating({ mutationKey: CONNECTION_MUTATION_KEY }) === 0) connectionMutation.mutate(input);
  };
  const disconnect = (source: ConnectionSource, account: ConnectedAccount, others: number) => modals.openConfirmModal({
    title: `${account.name || getProvider(source).label}の接続を解除しますか？`,
    children: <Text size="sm">保存済みの作品は削除されません。{account.active ? (others ? "解除すると、残りの一つ目のアカウントを使います。" : "再度保存・更新するには接続が必要です。") : ""}</Text>,
    labels: { confirm: "接続を解除", cancel: "キャンセル" }, confirmProps: DANGER_CONFIRM,
    onConfirm: () => changeConnection({ source, mode: "disconnect", key: account.key }),
  });
  const clear = (source: ConnectionSource) => modals.openConfirmModal({
    title: "保存された接続一覧を削除しますか？",
    children: <Text size="sm">この取得元の接続情報をすべて削除します。保存済みの作品は残ります。削除後にアカウントを登録し直してください。</Text>,
    labels: { confirm: "一覧を削除", cancel: "キャンセル" }, confirmProps: DANGER_CONFIRM,
    onConfirm: () => changeConnection({ source, mode: "clear" }),
  });
  const maintenanceMutation = useMutation({
    mutationFn: async () => {
      if (!nativeActions) throw new Error("デスクトップアプリで利用できます");
      const operation = startOperation({
        kind: "maintenance",
        label: "保存フォルダーの読み込み",
        onRetry: () => maintenanceMutation.mutate(),
      });
      try {
        const outcome = await shelfReimportFolders();
        // 飛ばしたものがあることを黙っていると、件数が合わない理由が誰にも
        // 分からない。何件・なぜ、を同じ行に出す。
        const summary = outcome.skipped.length
          ? `${outcome.imported}作品を追加し、${outcome.skipped.length}件は読み込めずスキップしました`
          : `${outcome.imported}作品を追加しました`;
        outcome.skipped.forEach((reason) => operation.log(reason, "warn"));
        operation.complete(summary);
        return summary;
      } catch (error) {
        operation.fail(error);
        throw error;
      }
    },
    // 再取り込みは作品を丸ごと増やすので、増えたときに古くなる場所すべてに
    // 知らせる（保存フォルダーから数百件戻ることがある）。
    onSuccess: (message) => {
      if (message) notifications.show({ color: "green", message });
      queryClient.invalidateQueries({ queryKey: ["library"] });
      queryClient.invalidateQueries({ queryKey: ["stats"] });
      invalidateWorkSetViews(queryClient);
    },
    onError: (error) => notifications.show({ color: "red", title: "操作に失敗しました", message: errorMessage(error) }),
  });
  /**
   * 作り直しを始める。**意味検索を切る側に倒れているときだけ、先に確認する。**
   *
   * この画面のスイッチは「その回だけの指定」ではなく機能そのものの入切で、
   * 切って作り直すと**作った埋め込みを捨てる**。9千件ぶんが消えて、入れ直すには
   * 全作品の作り直しが要る。作り直しの押しついでに起きてよい規模ではない。
   */
  const startRebuild = (includeSemantic: boolean) => {
    const covered = index.data?.semanticIndexedWorks ?? 0;
    if (includeSemantic || !index.data?.semanticEnabled) {
      rebuildMutation.mutate(includeSemantic);
      return;
    }
    modals.openConfirmModal({
      title: "意味検索をオフにしますか？",
      children: <Stack gap="sm">
        <Text size="sm">このまま作り直すと、<b>意味検索</b>が使えなくなります。</Text>
        <Text size="sm">{covered > 0 ? `作成済みの${formatNumber(covered)}作品分の意味検索データを削除します。` : "作成済みの意味検索データを削除します。"}もう一度オンにするときは、全作品分を作り直します。</Text>
        <Text size="sm" c="dimmed">標準検索とキーワード検索は、これまでどおり使えます。</Text>
      </Stack>,
      labels: { confirm: "オフにして作り直す", cancel: "キャンセル" },
      confirmProps: DANGER_CONFIRM,
      onConfirm: () => rebuildMutation.mutate(includeSemantic),
    });
  };

  const rebuildMutation = useMutation({
    mutationFn: async (includeSemantic: boolean) => {
      if (!nativeActions) throw new Error("デスクトップアプリで利用できます");
      const pending = index.data?.pendingWorks ?? index.data?.totalWorks ?? 0;
      const jobId = await startSearchRebuildIndex({ includeSemantic });
      const operation = startOperation({
        kind: "search",
        label: includeSemantic ? "検索データを作り直す（意味検索を含む）" : "検索データを作り直す",
        total: pending,
        onCancel: () => cancelSearchRebuildIndex(jobId),
        onRetry: () => rebuildMutation.mutate(includeSemantic),
      });
      rebuildOperationRef.current = operation;
      // 見張りは画面の外へ預ける。ここを離れても履歴が更新され続ける。
      trackManualRebuild({ jobId, operation, onSettled: settleManualRebuild });
      return jobId;
    },
    onError: (error) => notifications.show({ color: "red", title: "検索データを作り直せません", message: errorMessage(error) }),
  });
  // 操作の履歴と通知に載せるのは、ここから始めた実行だけ。起動時の自動の追いつきは
  // ヘッダーの表示が知らせるので、告知は要らず、毎回の通知はなおさら要らない。
  useEffect(() => {
    if (!rebuild || rebuild.status === "running") return;
    rebuildOperationRef.current = null;
    queryClient.invalidateQueries({ queryKey: ["search-index-status"] });
    void queryClient.invalidateQueries({ queryKey: ["shelf-diagnostics"] });
  }, [queryClient, rebuild]);
  // 自動の実行でも、このページの数字は変わる。
  const automaticFinished = rebuild && rebuild.origin === "automatic" && rebuild.status === "completed";
  useEffect(() => {
    if (automaticFinished) queryClient.invalidateQueries({ queryKey: ["search-index-status"] });
  }, [automaticFinished, queryClient]);

  const restore = useQuery({ queryKey: ["shelf-restore-state"], queryFn: shelfRestoreState });
  const nav = [
    { id: "connections", label: "アカウント", description: "pixiv・FANBOXの接続", icon: Icons.credentials, group: "接続とデータ", keywords: "サービス接続 認証 ログイン 再接続 トークン", problem: auth.data?.unreadable?.length ? "接続を読み取れません" : undefined },
    { id: "library", label: "保存とバックアップ", description: "保存先・バックアップ・復元", icon: Icons.database, group: "接続とデータ", keywords: "ローカルライブラリ フォルダー 再取り込み アーカイブ 書き出し 容量", problem: !restore.data?.pending && restore.data?.last?.error ? "前回の復元はできませんでした" : undefined },
    { id: "server", label: "サーバー", beta: true, description: "携帯・自動保存・同期", icon: Icons.server, group: "接続とデータ", keywords: "Android モバイル スマホ 外出先 送る piep-server" },
    { id: "appearance", label: "表示と操作", description: "テーマ・サイドバー・一覧", icon: Icons.appearance, group: "表示と検索", keywords: "外観 ダーク ライト 暗い 明るい 明るさ 文字 色 ページ 件数 高密度 余白 ショートカット キーボード" },
    { id: "search", label: "検索", description: "検索方法・検索データ", icon: Icons.search, group: "表示と検索", keywords: "インデックス 索引 意味検索 GPU" },
    { id: "assist", label: "AI機能", beta: true, description: "使うモデル・機能ごとの設定", icon: Icons.optimize, group: "表示と検索", keywords: "推論 サーバー あらすじ タグ 校正" },
    { id: "diagnostics", label: "診断とメンテナンス", description: "ファイルの確認・修復・容量", icon: Icons.diagnostics, group: "管理", keywords: "性能 最適化 エラー 画像 重複" },
    { id: "advanced", label: "詳細設定", description: "待ち時間・履歴の件数", icon: Icons.advancedSettings, group: "管理", keywords: "間隔 やり直し 再試行 リトライ 時間切れ タイムアウト 記録 送信 読む速さ 読了時間" },
    { id: "about", label: "piepについて", description: "バージョン・アプリの更新", icon: Icons.info, group: "管理", keywords: "アップデート リリース 対応サービス" },
  ];

  return (
    <div className="page settings-page">
      <div className="settings-nav-column"><SettingsNavigation items={nav} active={section} onSelect={(next) => { if (isSection(next)) setSection(next); }} /></div>
      <div className="settings-content" data-section={section}>
        <RuntimeNotice />
        {section === "connections" && (auth.isLoading ? <LoadingState label="接続の状態を確認しています" /> : auth.error ? <ErrorState error={auth.error} retry={() => auth.refetch()} /> : <ConnectionsSection auth={auth.data ?? { pixiv: null, fanbox: null }} disabled={!nativeActions || connectionPending} opening={connectionPending && connectionMutation.variables?.mode === "web" ? connectionMutation.variables.source : undefined} pixivForm={pixivForm} fanboxForm={fanboxForm} change={changeConnection} disconnect={disconnect} clear={clear} />)}
        {section === "library" && (stats.isLoading || shelfStatus.isLoading ? <LoadingState label="ライブラリの情報を読み込んでいます" /> : stats.error || shelfStatus.error ? <ErrorState error={stats.error ?? shelfStatus.error} retry={() => { stats.refetch(); shelfStatus.refetch(); }} /> : <LibrarySection stats={stats.data} path={shelfPath ?? undefined} runtime={nativeActions} pending={maintenanceMutation.isPending} busy={libraryOperationRunning} reimport={() => maintenanceMutation.mutate()} />)}
        {section === "server" && <ServerSection runtime={nativeActions} />}
        {section === "search" && (index.isLoading ? <LoadingState label="検索データを確認しています" /> : index.error ? <ErrorState error={index.error} retry={() => index.refetch()} /> : <SearchSection status={index.data} rebuild={rebuild} runtime={nativeActions} rebuilding={rebuildMutation.isPending || rebuild?.status === "running"} start={startRebuild} cancel={() => { if (rebuildOperationRef.current) { void requestOperationCancel(rebuildOperationRef.current.id); return; } if (rebuild) reportJobAction(cancelSearchRebuildIndex(rebuild.jobId), "検索データの作り直しを中止できません"); }} />)}
        {section === "assist" && <AssistSection />}
        {section === "diagnostics" && <DiagnosticsPage />}
        {section === "advanced" && <AdvancedSection />}
        {section === "appearance" && (listOverrides
          ? <ListOverridesSection back={() => navigate("/settings?section=appearance", { scroll: "top" })} />
          : <AppearanceSection colorScheme={colorScheme} setColorScheme={setColorScheme} openLists={() => navigate("/settings?section=appearance&view=lists", { scroll: "top" })} />)}
        {section === "about" && <AboutSection runtime={nativeActions} />}
      </div>
    </div>
  );
}
