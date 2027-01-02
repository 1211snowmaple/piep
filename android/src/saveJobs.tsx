import { dayTime, formatNumber } from "@shared/format";
import { useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { providerLabel } from "@shared/brand/providers";
import type { MobileSaveRequest } from "@shared/mobileApi";
import { showNotice } from "./editNotice";
import { Icons } from "./icons";
import { lookupPcWork, pcErrorMessage, type PcConnectionStatus, type PcWork } from "./pcApi";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { saveState, targetName, type SaveTarget } from "@shared/saveState";
import { requestSaves, withdrawSaves, workPageUrl, type SaveRequestList, type WaitingSave } from "./saveRequests";
import { connectedShelf } from "./shelf";
import { Sheet } from "./Sheet";
import { nativeBrowser, setSourcePage, type BrowserSource } from "./sourceBrowser";
import { saveRequestsKey } from "./useSaveRequests";

const count = (value: number) => formatNumber(value);

/** 依頼を、進み方で分ける。 */
export function useJobGroups(data: SaveRequestList | undefined) {
  return useMemo(() => {
    const unsent = data?.waiting ?? [];
    const items = (data?.items ?? []).filter((item) => !unsent.some((other) => other.requestId === item.requestId));
    const by = (tone: string) => items.filter((item) => saveState(item).tone === tone);
    return { unsent, busy: by("busy"), failed: by("failed"), saved: by("saved") };
  }, [data]);
}

/** 依頼にできる操作。どこで押しても同じことが起きるよう、一か所に置く。 */
export function useSaveActions(onOpenDetail: (work: PcWork) => void) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const run = async (work: (library: NonNullable<ReturnType<typeof connectedShelf>>) => Promise<unknown>) => {
    const library = connectedShelf();
    if (!library || busy) return;
    setBusy(true);
    try { await work(library); }
    catch (error) { showNotice(pcErrorMessage(error)); }
    finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: [saveRequestsKey] });
    }
  };
  return {
    busy,
    retry: (targets: (SaveTarget & { title?: string | null })[]) => run(async (library) => {
      const { refused, waiting, message } = await requestSaves(library, targets);
      if (refused.length) showNotice(refused[0].message);
      else if (waiting && message) showNotice(message);
    }),
    withdraw: (requestIds: string[]) => run((library) => withdrawSaves(library, requestIds)),
    open: async (target: SaveTarget) => {
      try {
        const work = await lookupPcWork(target.source, target.sourceId);
        if (work) onOpenDetail(work); else showNotice("ライブラリに見つかりません");
      }
      catch { showNotice("ライブラリに見つかりません"); }
    },
  };
}

/** 処理の一行。左に取得元、中に題と様子、右に操作。どの状態でも高さが変わらないよう、二行目はいつも取っておく。 */
export function JobRow({ source, icon, title, rest = 0, state, tone, detail, progress, action }: {
  source?: string;
  icon?: ReactNode;
  title: string;
  /** ほかにまとめてある作品の数。 */
  rest?: number;
  state: string;
  tone?: "busy" | "saved" | "failed";
  detail?: string | null;
  progress?: number;
  action?: ReactNode;
}) {
  return <li className="job-row">
    <span className="job-mark">{source ? <ProviderMark provider={source} compact /> : icon}</span>
    <div className="job-text">
      <p className="job-title"><strong>{title}</strong>{rest > 0 && <small>ほか{count(rest)}作品</small>}</p>
      <p className="job-state"><b data-tone={tone}>{state}</b>{detail && <span>{detail}</span>}</p>
    </div>
    {action}
    {progress !== undefined && <progress className="job-progress" value={progress} max={1} aria-label={`${title}の進み`} />}
  </li>;
}

export function UnsentRow({ items, actions }: { items: WaitingSave[]; actions: ReturnType<typeof useSaveActions> }) {
  const [first] = items;
  return <JobRow source={first.source} title={first.title ?? targetName(first)} rest={items.length - 1} state="未送信" detail="接続すると送ります"
    action={<button type="button" className="secondary-button" disabled={actions.busy} onClick={() => void actions.withdraw(items.map((item) => item.requestId))}>取り消す</button>} />;
}

/** 保存中と待機中をまとめた一行。中止は、まだ始めていない分を取り下げる。 */
export function BusyRow({ items, actions }: { items: MobileSaveRequest[]; actions: ReturnType<typeof useSaveActions> }) {
  const saving = items.find((item) => item.status === "saving");
  const first = saving ?? items[items.length - 1];
  const queued = items.filter((item) => item !== saving);
  const state = saveState(first);
  return <JobRow source={first.source} title={first.title ?? targetName(first)} rest={items.length - 1} state={state.text} tone="busy" detail={queued.length && saving ? `あと${count(queued.length)}作品` : state.detail}
    action={queued.length > 0 && <button type="button" className="danger-button" disabled={actions.busy} onClick={() => void actions.withdraw(queued.map((item) => item.requestId))}>中止</button>} />;
}

export function FailedRow({ item, actions, onReconnect, onOpenPage }: {
  item: MobileSaveRequest;
  actions: ReturnType<typeof useSaveActions>;
  onReconnect: (source: string) => void;
  onOpenPage: (source: BrowserSource, url: string) => void;
}) {
  const state = saveState(item);
  const page = !state.retry && nativeBrowser() !== null;
  return <JobRow source={item.source} title={item.title ?? targetName(item)} state={state.text} tone="failed" detail={state.detail ?? dayTime(item.updatedAt)}
    action={state.reconnect ? <button type="button" className="secondary-button" onClick={() => onReconnect(item.source)}>対処方法</button>
      : state.retry ? <button type="button" className="secondary-button" disabled={actions.busy} onClick={() => void actions.retry([item])}>再試行</button>
        : page ? <button type="button" className="secondary-button" onClick={() => { const source = item.source as BrowserSource; setSourcePage(source, workPageUrl(item)); onOpenPage(source, workPageUrl(item)); }}>ページを開く</button> : null} />;
}

/** デスクトップ版で行う手順。携帯では直せないことなので、何をどこで押すかだけを書く。 */
function Steps({ title, steps, note, onClose, footer }: { title: string; steps: string[]; note: string; onClose: () => void; footer?: ReactNode }) {
  return <Sheet title={title} onClose={onClose} className="steps-sheet" footer={footer ?? <button type="button" className="secondary-button" onClick={onClose}>閉じる</button>}>
    <ol className="steps">{steps.map((step) => <li key={step}>{step}</li>)}</ol>
    <p className="save-note">{note}</p>
  </Sheet>;
}

export function ReconnectSheet({ source, onClose, onRetry }: { source: string; onClose: () => void; onRetry?: () => void }) {
  const name = providerLabel(source);
  return <Steps title={`${name}に接続し直すには`} onClose={onClose}
    steps={["デスクトップ版で「設定」の「アカウント」を開く", `${name}にログインし直す`, "「設定」の「サーバー」で、「自動保存」の接続を渡し直す"]}
    note="接続し直したら、失敗した作品を再試行できます。"
    footer={onRetry && <><button type="button" className="secondary-button" onClick={onClose}>閉じる</button><button type="button" className="primary-button" onClick={() => { onRetry(); onClose(); }}>再試行</button></>} />;
}

export function PermissionSheet({ status, onCheck, onClose }: { status: PcConnectionStatus | null; onCheck: () => void; onClose: () => void }) {
  return <Steps title="この端末からの保存を許可するには" onClose={onClose}
    steps={["デスクトップ版で「設定」の「サーバー」を開く", status?.deviceName ? `「携帯」の欄で「${status.deviceName}」を探す` : "「携帯」の欄で、この端末を探す", "「保存」にチェックを付ける"]}
    note="許可すると、この画面からすぐに保存できます。"
    footer={<button type="button" className="primary-button steps-check" onClick={() => { onCheck(); onClose(); }}>許可を確認する</button>} />;
}

/** 一覧の行の右端に置く、次の画面へ進む印。 */
export const Onward = () => <Icons.next className="job-onward" aria-hidden="true" />;
