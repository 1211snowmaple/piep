import { useState } from "react";
import { providerLabel } from "@shared/brand/providers";
import { dayTime } from "@shared/dayTime";
import type { MobileUpdateSource } from "@shared/mobileApi";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { pcErrorMessage } from "./pcApi";
import { UpdatePlan } from "./UpdatePlan";
import { useUpdateCheck, useUpdateHistory } from "./useSaveRequests";
import { checkResult } from "@shared/updatePlan";

const statusText: Record<string, string> = { queued: "待機中", running: "確認中", paused: "途中まで", auth_required: "確認できませんでした", failed: "確認できませんでした", canceled: "中止しました", completed: "確認しました" };
/** 次にすることのある状態だけ、理由を書く。 */
const statusDetail: Record<string, string> = {
  paused: "残りは次回の自動保存で確認します。",
  auth_required: "接続が切れています。デスクトップ版で接続し直してください。",
  failed: "時間をおいて、もう一度確認してください。",
};
/** はじめに並べる履歴の数。 */
const SHOWN = 6;
const count = (value: number) => value.toLocaleString("ja-JP");

function sourceText(run: MobileUpdateSource | undefined, checking: boolean): string {
  if (!run) return checking ? "待機中" : "未確認";
  return run.status ? statusText[run.status] ?? run.status : "監視中の相手がいません";
}

/** サーバーの自動保存の様子。予定を待たずに始めることと、中止もできる。 */
export function UpdateCheckPage({ onShowWorks }: { onShowWorks: () => void }) {
  const [newOnly, setNewOnly] = useState(true);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { shelf, query, data, ask } = useUpdateCheck();
  const history = useUpdateHistory(data);
  const [historyOpen, setHistoryOpen] = useState(false);

  const send = async (...args: Parameters<typeof ask>) => {
    if (!shelf || sending) return;
    setSending(true);
    setProblem(null);
    try { await ask(...args); } catch (error) { setProblem(pcErrorMessage(error)); } finally { setSending(false); }
  };

  const last = data?.last;
  const blocked = !shelf ? "サーバーに接続すると確認できます。"
    : query.error && !data ? pcErrorMessage(query.error)
      : !data ? "読み込んでいます。"
        : !data.allowed ? "この端末からは確認を始められません。デスクトップ版の「設定」の「サーバー」で、この端末の「保存」にチェックを付けてください。"
          : !data.sources.length ? "サーバーが取得元に接続していません。デスクトップ版の「設定」の「サーバー」で接続を送ってください。" : null;
  // 渡した接続を外しても、前回確かめた分は見せる。
  const sources = data ? [...new Set([...data.sources, ...(last?.runs ?? []).map((run) => run.source)])] : [];

  return <div className="settings-page update-check">
    <h1 className="settings-title">自動保存</h1>
    {problem && <p className="inline-alert" role="alert">{problem}</p>}
    <div className="update-columns">
      <div className="update-column">
        <section className="settings-card">
          <div className="setting-title"><div><h2>今すぐ確認</h2><p>更新監視中の作者・シリーズ・作品を確認し、見つかった作品をサーバーに保存します。</p></div></div>
          <div className="setting-choice update-choice"><span>確認する内容</span><div role="group" aria-label="確認する内容">
            <button type="button" className={newOnly ? "selected" : ""} aria-pressed={newOnly} disabled={data?.checking} onClick={() => setNewOnly(true)}>新作</button>
            <button type="button" className={newOnly ? "" : "selected"} aria-pressed={!newOnly} disabled={data?.checking} onClick={() => setNewOnly(false)}>新作と改稿</button>
          </div></div>
          {blocked && <p className="save-note update-blocked">{blocked}</p>}
          <div className="settings-actions update-actions">
            {shelf && query.error && !data && <button type="button" className="secondary-button" disabled={query.isFetching} onClick={() => void query.refetch()}>再試行</button>}
            {data?.checking
              ? <button type="button" className="danger-button" disabled={blocked !== null || sending} onClick={() => void send("pc_cancel_update_check")}>確認を中止</button>
              : <button type="button" className="primary-button" disabled={blocked !== null || sending} onClick={() => void send("pc_start_update_check", { newWorksOnly: newOnly })}>確認を開始</button>}
          </div>
        </section>
        {sources.length > 0 && <>
          <div className="job-head"><h2>{data?.checking ? "確認中" : "前回の確認"}</h2>{last && <small>{dayTime(new Date(last.startedAt))}</small>}<div>{data?.next && !data.checking && <small>次回 {dayTime(new Date(data.next))}ごろ</small>}</div></div>
          <section className="settings-card">
            <ul className="update-sources">{sources.flatMap((source): { source: string; run?: MobileUpdateSource }[] => {
              const runs = (last?.runs ?? []).filter((item) => item.source === source);
              return runs.length ? runs.map((run) => ({ source, run })) : [{ source }];
            }).map(({ source, run }) => <li key={`${source}-${run?.newWorksOnly ?? ""}`}>
                <div className="save-row"><ProviderMark provider={source} compact /><strong>{providerLabel(source)}{run && <span className="update-kind">{run.target ? `${run.target}の新作` : run.newWorksOnly ? "新作" : "新作と改稿"}</span>}</strong><span className={`save-state${run?.status === "auth_required" || run?.status === "failed" ? " save-state--failed" : ""}`}>{sourceText(run, data?.checking ?? false)}</span></div>
                <dl className="update-counts">
                  <div><dt>確認</dt><dd>{run ? `${count(run.processed)} / ${count(run.totals)}` : "—"}</dd></div>
                  <div><dt>保存</dt><dd>{run ? count(run.saved) : "—"}</dd></div>
                  <div><dt>失敗</dt><dd>{run ? count(run.errors) : "—"}</dd></div>
                </dl>
                {run?.status && statusDetail[run.status] && <p className="save-note">{statusDetail[run.status]}</p>}
              </li>)}</ul>
            <div className="settings-actions"><button type="button" className="secondary-button" onClick={onShowWorks}>保存した作品を見る</button></div>
          </section>
        </>}
      </div>
      <div className="update-column">
        {data && data.schedules.length > 0 && <UpdatePlan data={data} disabled={!data.allowed || sending} onChange={(settings) => void send("pc_set_update_schedule", { settings })} />}
        {history.length > 0 && <>
          <div className="job-head"><h2>確認の履歴</h2></div>
          <ul className="job-list update-history">
            {(historyOpen ? history : history.slice(0, SHOWN)).map((entry) => {
              const [run] = entry.runs;
              return <li key={`${entry.startedAt}-${run.source}-${run.newWorksOnly}`} data-problem={run.status === "auth_required" || run.status === "failed" || undefined}>
                <ProviderMark provider={run.source} compact /><time dateTime={new Date(entry.startedAt).toISOString()}>{dayTime(new Date(entry.startedAt))}</time><span>{run.target && `${run.target}・`}{checkResult(run)}</span>
              </li>;
            })}
            {!historyOpen && history.length > SHOWN && <li className="update-history-more"><button type="button" className="job-more" onClick={() => setHistoryOpen(true)}>すべて見る（{history.length}回）</button></li>}
          </ul>
        </>}
      </div>
    </div>
  </div>;
}
