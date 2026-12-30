import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { providerLabel } from "@shared/brand/providers";
import { ProviderMark } from "./ProviderMark";
import type { SavesPageState } from "./appHistory";
import { lookupPcWork, pcErrorMessage, type PcConnectionStatus, type PcWork } from "./pcApi";
import { useSeenNotices } from "./notices";
import { requestSaves, saveState, saveTargetFrom, type SaveRequestList, type SaveTarget } from "./saveRequests";
import { connectedShelf, connectedShelfKey } from "./shelf";
import { saveRequestsKey, useSaveRequests } from "./useSaveRequests";

const targetKey = "save-target";

const targetName = ({ source, sourceId }: SaveTarget) => `${providerLabel(source)} の${source === "pixiv" ? "小説" : "投稿"} ${sourceId}`;

function serverHost(status: PcConnectionStatus | null): string {
  try { return new URL(status?.url ?? "").host; } catch { return ""; }
}

/**
 * 作品の保存をサーバーに頼み、結果を見る。共有や貼り付けの URL は入力欄に置くだけで、
 * 対象と保存先を見て押すまで送らない。
 */
export function SaveRequestsPage({ page, status, onSent, onOpenDetail }: {
  page: SavesPageState;
  status: PcConnectionStatus | null;
  /** 送った URL を履歴に残さない。戻ってきたときに同じ作品をまた頼む形にしないため。 */
  onSent: () => void;
  onOpenDetail: (work: PcWork) => void;
}) {
  const queryClient = useQueryClient();
  const [text, setText] = useState(page.shared?.text ?? "");
  const [sending, setSending] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const unanswered = useRef(false);
  const [refused, setRefused] = useState<SaveRequestList["refused"]>([]);
  // 同じ文字列をもう一度共有したときも、受け取った時刻で入れ直す。
  const received = useRef(page.shared?.at);
  useEffect(() => {
    if (!page.shared || page.shared.at === received.current) return;
    received.current = page.shared.at;
    setText(page.shared.text);
    setProblem(null);
  }, [page.shared]);

  const shelfKey = connectedShelfKey();
  const { shelf, list, data } = useSaveRequests();
  useSeenNotices("saves", Math.max(0, ...(data?.items ?? []).filter((item) => !saveState(item).active).map((item) => item.updatedAt)));

  useEffect(() => {
    if (!data) return;
    if (data.refused.length) setRefused(data.refused);
    // 送り直しが届いたら、返事が無かったという知らせを下げる。
    if (unanswered.current && !data.waiting.length) { unanswered.current = false; setProblem(null); }
  }, [data]);

  const target = saveTargetFrom(text);
  const work = target === "several" ? null : target;
  const saved = useQuery({
    queryKey: [targetKey, shelfKey, work?.source, work?.sourceId],
    queryFn: () => lookupPcWork(work!.source, work!.sourceId).catch(() => null),
    enabled: shelf !== null && work !== null,
    retry: false,
  }).data ?? null;

  const send = async (wanted: SaveTarget, fromForm: boolean) => {
    const library = connectedShelf();
    if (!library || sending) return;
    setSending(`${wanted.source}:${wanted.sourceId}`);
    setProblem(null);
    unanswered.current = false;
    setRefused([]);
    try {
      const { refused: [declined], waiting, message } = await requestSaves(library, [wanted]);
      if (declined) { setProblem(declined.message); return; }
      // 返事が無かった依頼は一覧に「送り直し待ち」で出る。入力欄にも残すと二度頼む形に見える。
      unanswered.current = waiting > 0;
      if (waiting) setProblem(message);
      if (fromForm) { setText(""); onSent(); }
    } catch (error) {
      setProblem(pcErrorMessage(error));
    } finally {
      setSending(null);
      void queryClient.invalidateQueries({ queryKey: [saveRequestsKey] });
    }
  };

  const open = async (wanted: SaveTarget) => {
    setProblem(null);
    try {
      const found = await lookupPcWork(wanted.source, wanted.sourceId);
      if (found) onOpenDetail(found);
    } catch { setProblem("ライブラリに見つかりません。ライブラリから外されたか、準備中です。"); }
  };

  const help = target === "several" ? "作品の URL が二つ以上あります。1 件ずつ頼んでください。"
    : text.trim() && !work ? "保存を頼めるのは、pixiv の小説と FANBOX の投稿のページです。"
      : "pixiv の小説か FANBOX の投稿の URL を貼り付けます。ほかのアプリの共有からも送れます。";
  const empty = data && !data.items.length && !data.waiting.length;

  return <div className="settings-page save-requests">
    <h1 className="settings-title">頼んだ作品</h1>
    {problem && <p className="inline-alert" role="alert">{problem}</p>}
    {refused.map((item) => <p key={`${item.source}:${item.sourceId}`} className="inline-alert" role="alert">{item.title ?? targetName(item)}：{item.message}</p>)}
    {!shelf ? <section className="settings-card"><p className="save-note">サーバーのライブラリにつながっているときに頼めます。</p></section>
      : list.error && !data ? <section className="settings-card"><p className="save-note">{pcErrorMessage(list.error)}</p><div className="settings-actions"><button type="button" className="secondary-button" disabled={list.isFetching} onClick={() => void list.refetch()}>もう一度確かめる</button></div></section>
        : data && !data.allowed ? <section className="settings-card"><p className="save-note">この端末からは、まだ頼めません。デスクトップ版の「設定 → サーバー」の「作品の保存を頼める携帯」で、この端末を入れてください。</p></section>
          : <section className="settings-card save-form">
            <label>作品の URL<textarea rows={3} value={text} maxLength={4000} inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(event) => { setText(event.target.value); setProblem(null); }} /></label>
            <p className="save-note">{help}</p>
            {work && <dl className="save-confirm">
              <dt>作品</dt><dd><ProviderMark source={work.source} compact />{saved ? saved.title : targetName(work)}</dd>
              <dt>保存先</dt><dd>{serverHost(status)}</dd>
              {saved && <><dt>ライブラリ</dt><dd>もう保存してあります。</dd></>}
            </dl>}
            <div className="settings-actions">
              {saved && <button type="button" className="secondary-button" onClick={() => onOpenDetail(saved)}>作品を開く</button>}
              <button type="button" className="primary-button" disabled={!work || !data || sending !== null} onClick={() => work && void send(work, true)}>保存を頼む</button>
            </div>
          </section>}
    {data && !empty && <>
      <h2 className="settings-group">結果</h2>
      <ul className="save-list">
        {data.waiting.map((item) => <li key={item.requestId} className="settings-card">
          <div className="save-row"><ProviderMark source={item.source} compact /><strong>{item.title ?? targetName(item)}</strong><span className="save-state">送り直し待ち</span></div>
          <p className="save-note">サーバーの返事を待っています。届きしだい、結果に変わります。</p>
        </li>)}
        {data.items.filter((item) => !data.waiting.some((other) => other.requestId === item.requestId)).map((item) => {
          const state = saveState(item);
          return <li key={item.requestId} className="settings-card">
            <div className="save-row"><ProviderMark source={item.source} compact /><strong>{item.title ?? targetName(item)}</strong><span className={`save-state save-state--${item.status}`}>{state.label}</span></div>
            {state.detail && <p className="save-note">{state.detail}</p>}
            {(state.retry || state.open) && <div className="settings-actions">
              {state.retry && data.allowed && <button type="button" className="secondary-button" disabled={sending !== null} onClick={() => void send(item, false)}>頼み直す</button>}
              {state.open && <button type="button" className="secondary-button" onClick={() => void open(item)}>作品を開く</button>}
            </div>}
          </li>;
        })}
      </ul>
    </>}
  </div>;
}
