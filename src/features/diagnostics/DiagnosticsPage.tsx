import { useEffect, useState } from "react";
import { Button, Loader, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAppNavigate } from "@/app/router";
import { ErrorState, LoadingState } from "@/components/AsyncState";
import { DangerButton } from "@/components/DangerButton";
import { SettingRow } from "@/components/SettingRow";
import { startOperation } from "@/features/jobs/operationJobs";
import { searchShelf } from "@/features/library/shelf";
import { SettingsFacts, SettingsGroup, SettingsHead } from "@/features/settings/SettingsParts";
import { errorMessage, formatBytes, formatNumber, formatFreshness } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { getIpc } from "@/services/ipc";
import {
  shelfDiagnostics,
  shelfMaintain,
  shelfOptimizeSearchIndex,
  shelfReclaim,
  shelfVerify,
} from "@/services/shelfHealthApi";
import { EntityProfilesRow, useEntityProfileStatus } from "./EntityProfilesRow";
import { OriginalImagesRow, useOriginalImageStatus } from "./OriginalImagesRow";

const bytesOrUnknown = (value: number | null) => value === null ? "取得できません" : formatBytes(value);

/**
 * 診断とメンテナンス。上から「見つかった問題」「メンテナンス」「使用状況」。
 *
 * 数えるのはデータベースと検索データの大きさだけで、ファイルの中身は読まない（開いたときに測る）。
 * 問題の行は、測り終えてからまとめて出す。一つずつ出すと、押そうとした行が下へ逃げる。
 */
export default function DiagnosticsPage() {
  const unavailableReason = getIpc().maintenanceUnavailableReason;
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const diagnostics = useQuery({
    queryKey: ["shelf-diagnostics"],
    queryFn: shelfDiagnostics,
    staleTime: 30_000,
  });
  // 一部しか保存できていない作品。更新の確認で取り直せるので、一覧のその絞り込みへ案内する。
  const partial = useQuery({
    queryKey: ["shelf-partial-count"],
    queryFn: () => searchShelf({ acquisitionFilter: "incomplete", limit: 1 }).then((page) => page.totalEstimate ?? 0),
    staleTime: 60_000,
  });
  const profiles = useEntityProfileStatus();
  const images = useOriginalImageStatus();
  const refresh = () => {
    void diagnostics.refetch();
    void queryClient.invalidateQueries({ queryKey: ["search-index-status"] });
  };

  const run = <T,>(label: string, detail: string, action: () => Promise<T>, done: (result: T) => string) =>
    async () => {
      const operation = startOperation({ kind: "maintenance", label, detail });
      try {
        const result = await action();
        const message = done(result);
        operation.complete(message);
        notifications.show({ color: "green", title: label, message });
        refresh();
        return result;
      } catch (error) {
        operation.fail(error);
        throw error;
      }
    };
  const failed = (title: string) => (error: unknown) =>
    notifications.show({ color: "red", title, message: errorMessage(error) });

  const verify = useMutation({
    mutationFn: run("保存したファイルを確認", "保存した全ファイルを読み、保存したときの内容と同じか調べています", shelfVerify,
      (files) => `${formatNumber(files)}ファイルを確認し、問題は見つかりませんでした`),
    onError: failed("ファイルに問題が見つかりました"),
  });
  const reclaim = useMutation({
    mutationFn: run("不要なファイルを整理", "どの作品にも使われていないファイルを別の場所に移し、期限の過ぎた物を削除しています", shelfReclaim,
      (report) => report.quarantined_chunks || report.deleted_chunks
        ? `${formatNumber(report.quarantined_chunks)}件を別の場所に移し、${formatBytes(report.deleted_bytes)}を削除しました`
        : "不要なファイルはありませんでした"),
    onError: failed("ファイルを整理できません"),
  });
  const maintain = useMutation({
    mutationFn: (compact: boolean) => run(compact ? "データベースを圧縮" : "データベースを最適化", compact ? "使っていない領域を詰めて、ファイルを小さくします" : "検索や一覧の表示が遅くならないように整理します", () => shelfMaintain(compact),
      (result) => result.compacted ? `${formatBytes(result.beforeBytes)} → ${formatBytes(result.afterBytes)}` : "最適化しました")(),
    onError: failed("データベースを整理できません"),
  });
  const optimize = useMutation({
    mutationFn: run("検索データを最適化", "分かれている検索データをまとめています", shelfOptimizeSearchIndex,
      (result) => result.optimized
        ? `${formatNumber(result.beforeSegments)} → ${formatNumber(result.afterSegments)}個にまとめ、${formatBytes(result.reclaimedBytes)}減りました`
        : "検索データはすでに最適です"),
    onError: failed("検索データを最適化できません"),
  });
  const running = Boolean(profiles.data?.running) || Boolean(images.data?.running) || verify.isPending || reclaim.isPending || maintain.isPending || optimize.isPending;
  const lock = Boolean(unavailableReason) || running;

  const confirmCompact = () => modals.openConfirmModal({
    title: "データベースを圧縮しますか？",
    children: <Text size="sm">処理が終わるまで、ライブラリを操作できません。始める前に必要な空き容量を確認し、足りないときは何も変更せずに中止します。</Text>,
    labels: { confirm: "圧縮する", cancel: "キャンセル" },
    onConfirm: () => maintain.mutate(true),
  });

  const data = diagnostics.data;
  const index = data?.searchIndex;
  const partialCount = partial.data ?? 0;
  const fragmented = data !== undefined && data.fragmentationPercent >= 20;
  // 一度そろったら、後の確認し直しでは画面を戻さない。失敗した問い合わせは行が付くたびに
  // やり直すので、ここで戻すと「確認中」と行の表示を繰り返す。
  const [measured, setMeasured] = useState(false);
  const settled = !diagnostics.isLoading && !partial.isLoading && !profiles.isLoading && !images.isLoading;
  useEffect(() => { if (settled) setMeasured(true); }, [settled]);
  const measuring = !measured && !settled;
  const imageCount = images.data ? images.data.covers + images.data.illustrations : 0;
  const problems = [partialCount > 0, Boolean(profiles.data?.totalCount), imageCount > 0, fragmented, Boolean(data?.pendingLibraryTasks)].filter(Boolean).length;
  const checkedAt = data ? `${formatFreshness(data.measuredAt)}に確認` : undefined;
  const refreshAll = () => { void diagnostics.refetch(); void partial.refetch(); void profiles.refetch(); void images.refetch(); };
  const head = measuring || diagnostics.isFetching
    ? { icon: <Loader size={16} />, status: "確認しています" }
    : diagnostics.error
      ? { tone: "bad" as const, status: "確認できませんでした" }
      : problems
        ? { tone: "info" as const, status: `${problems}件の問題が見つかりました`, sub: checkedAt }
        : { tone: "ok" as const, status: "問題は見つかりませんでした", sub: checkedAt };

  return <>
    <SettingsHead
      title="診断とメンテナンス"
      {...head}
      actions={<Button variant="default" leftSection={<Icons.retry size={IconSize.menu} />} loading={diagnostics.isFetching} onClick={refreshAll}>再確認</Button>}
    />
    {unavailableReason && <p className="settings-lead">{unavailableReason}</p>}
    {measuring ? <LoadingState label="ライブラリの状態を確認しています" /> : <>
      {diagnostics.error && <ErrorState error={diagnostics.error} retry={() => void diagnostics.refetch()} />}
      {/* 行が一つも無ければ、見出しごと消える（app.css）。 */}
      <SettingsGroup title="見つかった問題">
        {partialCount > 0 && <SettingRow
          label="一部だけ保存した作品"
          description={`${formatNumber(partialCount)}作品で、画像や添付ファイルの一部を取得できていません。更新を確認すると取得し直せます`}
          control={<Button variant="default" onClick={() => navigate("/library?acquisition=incomplete")}>{`${formatNumber(partialCount)}作品を見る`}</Button>}
        />}
        <EntityProfilesRow />
        <OriginalImagesRow />
        {fragmented && data && <SettingRow
          label="データベースの空き領域"
          description={`${formatBytes(data.databaseBytes)}のうち${data.fragmentationPercent.toFixed(0)}%が空いています。圧縮すると約${formatBytes(Math.max(0, data.databaseBytes - data.liveDatabaseBytes))}減ります`}
          control={<Button variant="default" loading={maintain.isPending && maintain.variables === true} disabled={lock} title={unavailableReason} onClick={confirmCompact}>データベースを圧縮</Button>}
        />}
        {Boolean(data?.pendingLibraryTasks) && <SettingRow
          label="データの整理"
          description={`整理が${formatNumber(data?.pendingLibraryTasks)}件残っています。次に起動したときに続けます`}
          control={<span className="settings-value">操作は不要です</span>}
        />}
      </SettingsGroup>
      <SettingsGroup title="メンテナンス">
        <SettingRow
          label="保存したファイルを確認"
          description="すべてのファイルを読み、保存したときの内容と同じか調べます。何も変更しません"
          control={<Button variant="default" aria-label="保存したファイルを確認" loading={verify.isPending} disabled={lock} title={unavailableReason} onClick={() => verify.mutate()}>確認する</Button>}
        />
        <SettingRow
          label="不要なファイルを整理"
          description="どの作品にも使われていないファイルを別の場所に移し、7日後に削除します"
          control={<DangerButton aria-label="不要なファイルを整理" loading={reclaim.isPending} disabled={lock} title={unavailableReason} onClick={() => reclaim.mutate()}>整理する</DangerButton>}
        />
        <SettingRow
          label="データベースを最適化"
          description="検索や一覧の表示が遅くなるのを防ぎます。数秒で終わります"
          control={<Button variant="default" aria-label="データベースを最適化" loading={maintain.isPending && maintain.variables === false} disabled={lock} title={unavailableReason} onClick={() => maintain.mutate(false)}>最適化する</Button>}
        />
        <SettingRow
          label="検索データを最適化"
          description={!data ? "検索データの状態を確認できていません" : data.lexicalIndexSegments <= 1 ? "一つにまとまっています。最適化は不要です" : `${formatNumber(data.lexicalIndexSegments)}個に分かれています。まとめると検索が速くなります`}
          control={<Button variant="default" aria-label="検索データを最適化" loading={optimize.isPending} disabled={lock || !data || data.lexicalIndexSegments <= 1} title={unavailableReason} onClick={() => optimize.mutate()}>最適化する</Button>}
        />
      </SettingsGroup>
      {data && <SettingsGroup title="使用状況" note="ほかへは送信しません" bare>
        <SettingsFacts items={[
          { label: "作品", value: `${formatNumber(data.works)}作品` },
          { label: "作品の版", value: `${formatNumber(data.versions)}版` },
          { label: "文字数", value: `${formatNumber(data.textLength)}字` },
          { label: "検索できる作品", value: `${formatNumber(index?.indexedWorks)} / ${formatNumber(index?.totalWorks)}` },
          { label: "保存したファイル", value: `${formatBytes(data.storedBytes)}・${formatNumber(data.files)}件` },
          { label: "検索データ", value: `${formatBytes(data.lexicalIndexBytes)}・以前の版${formatBytes(data.historyIndexBytes)}` },
          { label: "重複を除く前の容量", value: formatBytes(data.logicalBytes) },
          { label: "意味検索のデータ", value: index?.semanticEnabled ? `${formatBytes(data.semanticIndexBytes)}・${formatNumber(index.semanticIndexedWorks)}作品` : "使っていません" },
          { label: "データベース", value: `${formatBytes(data.databaseBytes)}・書き込み待ち${formatBytes(data.walBytes)}` },
          { label: "メモリ", value: `${bytesOrUnknown(data.processPrivateMemoryBytes ?? data.processMemoryBytes)}・GPU ${bytesOrUnknown(data.gpuDedicatedMemoryBytes)}` },
        ]} />
      </SettingsGroup>}
    </>}
  </>;
}
