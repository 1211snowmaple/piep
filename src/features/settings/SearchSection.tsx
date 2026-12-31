import { useEffect, useState } from "react";
import { Button, Loader, Progress, Radio, Switch } from "@mantine/core";
import { DangerButton } from "@/components/DangerButton";
import { JobProgress } from "@/components/JobProgress";
import { SettingRow } from "@/components/SettingRow";
import { formatNumber } from "@/lib/format";
import { searchModes, parseSearchMode, useDefaultSearchMode } from "@/lib/searchPreferences";
import type { SearchRebuildProgress } from "@/services/searchApi";
import type { SearchIndexStatus } from "@/types/library";
import { SettingsGroup, SettingsHead } from "./SettingsParts";

const REBUILD_PHASE_LABEL: Record<string, string> = {
  preparing: "対象を数えています",
  indexing: "本文を読み取っています",
  committing: "検索データを保存しています",
  ready: "完了しました",
  failed: "失敗しました",
};

export function SearchSection({ status, rebuild, runtime, rebuilding, start, cancel }: { status?: SearchIndexStatus; rebuild: SearchRebuildProgress | null; runtime: boolean; rebuilding: boolean; start: (includeSemantic: boolean) => void; cancel: () => void }) {
  const [defaultSearchMode, setDefaultSearchMode] = useDefaultSearchMode();
  const [includeSemantic, setIncludeSemantic] = useState(status?.semanticEnabled ?? false);
  useEffect(() => setIncludeSemantic(status?.semanticEnabled ?? false), [status?.semanticEnabled]);
  const indexedRatio = status?.totalWorks ? status.indexedWorks / status.totalWorks * 100 : 100;
  const running = rebuilding && rebuild && rebuild.status === "running" ? rebuild : null;
  const semanticChanged = status !== undefined && includeSemantic !== Boolean(status.semanticEnabled);
  const head = rebuilding
    ? { icon: <Loader size={16} />, status: "検索データを作成しています", sub: "作成している間も検索できます" }
    : status?.isComplete
      ? { tone: "ok" as const, status: "検索データは最新です" }
      : { tone: "warn" as const, status: `${formatNumber(status?.pendingWorks)}作品がまだ検索に反映されていません`, sub: "「未反映の作品を反映」で検索できるようになります" };
  return <>
    <SettingsHead title="検索" {...head} />
    <Radio.Group value={defaultSearchMode} onChange={(value) => setDefaultSearchMode(parseSearchMode(value))} aria-label="いつもの検索方法">
      <SettingsGroup title="いつもの検索方法" note="検索欄でも切り替えられます">
        {searchModes.map((mode) => <div key={mode.value} className="setting-row setting-choice">
          <Radio value={mode.value} label={mode.label} description={mode.value === "semantic" && status && !status.semanticEnabled
            ? `${mode.description}。使うには、下の「意味検索を使う」をオンにしてください`
            : mode.description} />
        </div>)}
      </SettingsGroup>
    </Radio.Group>
    <SettingsGroup title="検索データ" description="作り直している間も検索できます。中止したりアプリを閉じたりしても、次は続きから始めます。">
      <SettingRow
        label="検索データ"
        description={`${formatNumber(status?.indexedWorks)} / ${formatNumber(status?.totalWorks)}作品`}
        control={rebuilding
          ? <DangerButton onClick={cancel}>中止</DangerButton>
          /* 状態が届くまでは押させない。届く前の `includeSemantic` は false なので、押せてしまうと意味検索を切る側に倒れる。 */
          : <Button variant={status?.isComplete ? "default" : "filled"} disabled={!runtime || !status} onClick={() => start(includeSemantic)}>{status?.isComplete ? "検索データを作り直す" : "未反映の作品を反映"}</Button>}
      >
        <div className="settings-progress">{running
          ? <JobProgress
              phase={REBUILD_PHASE_LABEL[running.phase ?? ""] ?? "処理しています"}
              processed={running.processed ?? 0}
              total={running.processedTotal ?? null}
              rate={running.throughputPerSec ?? null}
              etaSeconds={running.etaSeconds ?? null}
              unit="作品"
              note={running.failed ? `${formatNumber(running.failed)}作品は元のファイルを読み込めず、スキップしました` : null}
            />
          : <Progress value={indexedRatio} color={status?.isComplete ? "green" : "yellow"} aria-label="検索できる作品の割合" />}</div>
      </SettingRow>
      <SettingRow
        label="意味検索を使う"
        descriptionId="semantic-switch"
        description={semanticChanged
          ? <b>「{status?.isComplete ? "検索データを作り直す" : "未反映の作品を反映"}」を押すと反映します</b>
          : "検索データを作り直すと反映します。オフにして作り直すと、意味検索のデータを削除します"}
        control={<Switch aria-label="意味検索を使う" aria-describedby="semantic-switch" checked={includeSemantic} disabled={rebuilding} onChange={(event) => setIncludeSemantic(event.currentTarget.checked)} />}
      />
      <SettingRow
        label="意味検索のモデル"
        description="初めて意味検索を使うときに読み込みます。使える環境ではGPUを使います"
        control={<span className="settings-value">{!status?.semanticEnabled ? "使っていません" : !status.semanticModelReady ? "まだ読み込んでいません" : `利用できます・${status.gpuEnabled ? "GPU" : "CPU"}を使用`}</span>}
      />
      {/* 断片の数だけでは、どこまで届いているのかが分からない。作品数で言う。 */}
      <SettingRow
        label="意味検索できる作品"
        description={status?.semanticEnabled && status.semanticPendingWorks
          ? `${formatNumber(status.semanticPendingWorks)}作品はまだ対象になっていません。検索データを作り直すと追いつきます`
          : `文章の一部分ごとに${formatNumber(status?.semanticIndexedChunks)}件のデータがあります`}
        control={<span className="settings-value">{formatNumber(status?.semanticIndexedWorks)} / {formatNumber(status?.totalWorks)}作品</span>}
      />
    </SettingsGroup>
  </>;
}
