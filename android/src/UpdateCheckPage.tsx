import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { providerLabel } from "@shared/brand/providers";
import type { MobileUpdateCheck, MobileUpdateSource } from "@shared/mobileApi";
import { ProviderMark } from "./ProviderMark";
import { useSeenNotices } from "./notices";
import { pcErrorMessage } from "./pcApi";
import { connectedShelf, connectedShelfKey } from "./shelf";
import { refreshAfterSave } from "./useSaveRequests";

const POLL_MS = 4_000;
const checkKey = "update-check";

/** 取得元の一覧のうち、保存していない作品を探す入口になるもの。 */
const LISTS = [
  { label: "フォロー新着", url: "https://www.pixiv.net/novel/bookmark_new.php" },
  { label: "ブックマーク", url: "https://www.pixiv.net/novel/bookmark.php" },
];

const statusText: Record<string, string> = { queued: "待っています", running: "確認中", paused: "途中まで", auth_required: "要対応", failed: "要対応", canceled: "中止", completed: "完了" };
/** 次にすることのある状態だけ、理由を書く。 */
const statusDetail: Record<string, string> = {
  paused: "途中で止まりました。残りは次の確認で確かめます。",
  auth_required: "取得元の接続が切れています。デスクトップ版で接続し直してください。",
  failed: "完了できませんでした。時間をおいて、もう一度始めてください。",
};
const count = (value: number) => value.toLocaleString("ja-JP");

function sourceText(run: MobileUpdateSource | undefined, checking: boolean): string {
  if (!run) return checking ? "待っています" : "未確認";
  return run.status ? statusText[run.status] ?? run.status : "対象なし";
}

/** サーバーの新作・改稿の確認を始めて、様子を見る。見つけた分はサーバーが保存する。 */
export function UpdateCheckPage({ onShowWorks, onOpenList }: {
  onShowWorks: () => void;
  onOpenList: (url: string) => void;
}) {
  const queryClient = useQueryClient();
  const [newOnly, setNewOnly] = useState(true);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const shelf = connectedShelf();
  const queryKey = [checkKey, connectedShelfKey()];
  const query = useQuery({
    queryKey,
    queryFn: () => invoke<MobileUpdateCheck>("pc_update_check", { library: shelf }),
    enabled: shelf !== null,
    staleTime: 0,
    retry: false,
    refetchInterval: ({ state: { data } }) => data?.checking ? POLL_MS : false,
  });
  const data = shelf ? query.data : undefined;

  const wasChecking = useRef(false);
  useEffect(() => {
    if (!data) return;
    if (wasChecking.current && !data.checking) refreshAfterSave(queryClient, checkKey);
    wasChecking.current = data.checking;
  }, [data, queryClient]);

  const shownAt = data && !data.checking ? data.last?.startedAt ?? null : null;
  useSeenNotices("checks", shownAt);
  useSeenNotices("works", shownAt);

  const start = async () => {
    if (!shelf || starting) return;
    setStarting(true);
    setProblem(null);
    try {
      queryClient.setQueryData(queryKey, await invoke<MobileUpdateCheck>("pc_start_update_check", { library: shelf, newWorksOnly: newOnly }));
    } catch (error) {
      setProblem(pcErrorMessage(error));
      void query.refetch();
    } finally {
      setStarting(false);
    }
  };

  const last = data?.last;
  const blocked = !shelf ? "サーバーのライブラリにつながっているときに使えます。"
    : query.error && !data ? pcErrorMessage(query.error)
      : !data ? "サーバーに確かめています。"
        : !data.allowed ? "この端末からは、まだ始められません。デスクトップ版の「設定 → サーバー」の「作品の保存を頼める携帯」で、この端末を入れてください。"
          : !data.sources.length ? "サーバーに取得元の接続がありません。デスクトップ版の「設定 → サーバー」で渡してください。" : null;
  // 渡した接続を外しても、前回確かめた分は見せる。
  const sources = data ? [...new Set([...data.sources, ...(last?.runs ?? []).map((run) => run.source)])] : [];

  return <div className="settings-page update-check">
    <h1 className="settings-title">新作・改稿</h1>
    {problem && <p className="inline-alert" role="alert">{problem}</p>}
    <section className="settings-card">
      <p className="save-note">監視している作者・シリーズ・作品をサーバーが確かめて、見つけた分を保存します。</p>
      <div className="setting-choice update-choice"><span>確かめる範囲</span><div role="group" aria-label="確かめる範囲">
        <button type="button" className={newOnly ? "selected" : ""} aria-pressed={newOnly} onClick={() => setNewOnly(true)}>新作だけ</button>
        <button type="button" className={newOnly ? "" : "selected"} aria-pressed={!newOnly} onClick={() => setNewOnly(false)}>改稿も</button>
      </div></div>
      {blocked && <p className="save-note update-blocked">{blocked}</p>}
      <div className="settings-actions">
        {shelf && query.error && !data && <button type="button" className="secondary-button" disabled={query.isFetching} onClick={() => void query.refetch()}>もう一度確かめる</button>}
        <button type="button" className="primary-button" disabled={blocked !== null || starting || data?.checking} onClick={() => void start()}>{data?.checking ? "確認しています" : "確認を始める"}</button>
      </div>
    </section>
    {sources.length > 0 && <>
      <h2 className="settings-group">{data?.checking ? "今の確認" : "前回の確認"}</h2>
      <section className="settings-card">
        <p className="save-note">{last ? `${new Date(last.startedAt).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} に開始` : "まだ確認していません"}</p>
        <ul className="update-sources">{sources.flatMap((source): { source: string; run?: MobileUpdateSource }[] => {
          const runs = (last?.runs ?? []).filter((item) => item.source === source);
          return runs.length ? runs.map((run) => ({ source, run })) : [{ source }];
        }).map(({ source, run }) => <li key={`${source}-${run?.newWorksOnly ?? ""}`}>
            <div className="save-row"><ProviderMark source={source} compact /><strong>{providerLabel(source)}{run && <span className="update-kind">{run.newWorksOnly ? "新作" : "新作と改稿"}</span>}</strong><span className={`save-state${run?.status === "auth_required" || run?.status === "failed" ? " save-state--attention" : ""}`}>{sourceText(run, data?.checking ?? false)}</span></div>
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
    <h2 className="settings-group">一覧から選ぶ</h2>
    <section className="settings-card">
      <p className="save-note">監視していない作者の作品は、{providerLabel("pixiv")} の一覧を開いて選べます。</p>
      <div className="settings-actions">{LISTS.map((list) => <button key={list.url} type="button" className="secondary-button" onClick={() => onOpenList(list.url)}>{list.label}</button>)}</div>
    </section>
  </div>;
}
