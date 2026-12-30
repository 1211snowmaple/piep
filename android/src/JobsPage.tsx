import { useEffect, useState } from "react";
import { useEpubs, type EpubItem } from "./epubs";
import { EpubRow } from "./EpubSheet";
import { showNotice } from "./editNotice";
import { pcErrorMessage, type PcWork } from "./pcApi";
import { saveState, targetName } from "./saveRequests";
import { BusyRow, FailedRow, JobRow, ReconnectSheet, UnsentRow, useJobGroups, useSaveActions } from "./saveJobs";
import type { BrowserSource } from "./sourceBrowser";
import { useSaveRequests } from "./useSaveRequests";
import { useSeenNotices } from "./notices";
import { dayTime } from "@shared/dayTime";

const FILTERS = [["all", "すべて"], ["busy", "進行中"], ["failed", "失敗"], ["saved", "保存済み"]] as const;
type Filter = (typeof FILTERS)[number][0];

const epubFilter = ({ server }: EpubItem): Filter => server?.status === "failed" ? "failed" : server?.status === "waiting" || server?.status === "building" ? "busy" : "all";

/** この端末から保存した作品と書き出した EPUB の、進み方と結果。 */
export function JobsPage({ onOpenDetail, onOpenPage }: { onOpenDetail: (work: PcWork) => void; onOpenPage: (source: BrowserSource, url: string) => void }) {
  const { shelf, list, data } = useSaveRequests();
  const groups = useJobGroups(data);
  const actions = useSaveActions(onOpenDetail);
  const [filter, setFilter] = useState<Filter>("all");
  const [reconnect, setReconnect] = useState<string | null>(null);
  useSeenJobs(data);
  const { unsent, busy, failed, saved } = groups;
  const allEpubs = useEpubs();
  const epubCount = (kind: Filter) => allEpubs.filter((item) => epubFilter(item) === kind).length;
  const counts: Record<Filter, number> = { all: 0, busy: busy.length + unsent.length + epubCount("busy"), failed: failed.length + epubCount("failed"), saved: 0 };
  const show = (kind: Filter) => filter === "all" || filter === kind;
  const cutOff = failed.filter((item) => item.reason === "auth_required" && item.source === reconnect);
  const retryable = failed.filter((item) => saveState(item).retry);
  const epubs = allEpubs.filter((item) => filter === "all" || epubFilter(item) === filter);
  // 受け取った本は端末にあるので、サーバーにつながらなくても出す。
  const epubSection = epubs.length > 0 && <section aria-label="EPUB">
    <div className="job-head"><h2>EPUB</h2></div>
    <ul className="job-list">{epubs.map((item) => <EpubRow key={item.requestId} item={item} />)}</ul>
  </section>;
  const nothing = data && !epubs.length && ![["busy", busy.length + unsent.length], ["failed", failed.length], ["saved", saved.length]].some(([kind, size]) => size && show(kind as Filter));

  return <div className="settings-page jobs-page">
    <h1 className="settings-title">処理状況</h1>
    <div className="job-filters" role="group" aria-label="表示する処理">{FILTERS.map(([id, label]) => <button type="button" key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}{counts[id] > 0 && <span>{counts[id]}</span>}</button>)}</div>
    {(!shelf || !data) && epubSection}
    {!shelf ? <section className="empty-card"><h2>サーバーに接続していません</h2><p>接続すると、処理状況を確認できます。</p></section>
      : !data ? list.error ? <section className="empty-card"><h2>処理状況を読み込めません</h2><p>{pcErrorMessage(list.error)}</p><button type="button" className="secondary-button" disabled={list.isFetching} onClick={() => void list.refetch()}>再試行</button></section>
        : <p className="save-note" role="status">読み込んでいます</p>
        : nothing ? <section className="empty-card"><h2>{filter === "all" ? "処理はまだありません" : `${FILTERS.find(([id]) => id === filter)![1]}の処理はありません`}</h2><p>この端末から保存した作品と書き出したEPUBが、ここに並びます。</p></section>
          : <>
            {show("failed") && failed.length > 0 && <section aria-label="失敗">
              <div className="job-head"><h2>失敗</h2><div>
                <button type="button" className="text-button" disabled={actions.busy} onClick={() => void actions.withdraw(failed.map((item) => item.requestId))}>一覧から消す</button>
                {retryable.length > 1 && <button type="button" className="text-button" disabled={actions.busy} onClick={() => void actions.retry(retryable)}>すべて再試行</button>}
              </div></div>
              <ul className="job-list">{failed.map((item) => <FailedRow key={item.requestId} item={item} actions={actions} onReconnect={setReconnect} onOpenPage={onOpenPage} />)}</ul>
            </section>}
            {show("busy") && busy.length + unsent.length > 0 && <section aria-label="進行中">
              <div className="job-head"><h2>進行中</h2></div>
              <ul className="job-list">
                {unsent.length > 0 && <UnsentRow items={unsent} actions={actions} />}
                {busy.length > 0 && <BusyRow items={busy} actions={actions} />}
              </ul>
            </section>}
            {epubSection}
            {show("saved") && saved.length > 0 && <section aria-label="保存済み">
              <div className="job-head"><h2>保存済み</h2></div>
              <ul className="job-list">{saved.map((item) => <JobRow key={item.requestId} source={item.source} title={item.title ?? targetName(item)} state="保存しました" tone="saved" detail={dayTime(new Date(item.updatedAt))} action={<button type="button" className="secondary-button" onClick={() => void actions.open(item)}>作品を開く</button>} />)}</ul>
            </section>}
          </>}
    {reconnect && <ReconnectSheet source={reconnect} onClose={() => setReconnect(null)} onRetry={cutOff.length ? () => void actions.retry(cutOff) : undefined} />}
  </div>;
}

/** 画面で見た結果は、もう知らせない。送り直して断られた依頼は、一覧に残らないので一度だけ知らせる。 */
export function useSeenJobs(data: ReturnType<typeof useSaveRequests>["data"]) {
  useSeenNotices("saves", Math.max(0, ...(data?.items ?? []).filter((item) => !saveState(item).active).map((item) => item.updatedAt)));
  useEffect(() => {
    const [refused] = data?.refused ?? [];
    if (refused) showNotice(`${refused.title ?? targetName(refused)}：${refused.message}`);
  }, [data]);
}
