import { MoreLink } from "@shared/ui/MoreLink";
import { calendarDate, dayTime, formatNumber } from "@shared/format";
import type { ReaderOpening } from "./OnlineReader";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { providerLabel } from "@shared/brand/providers";
import type { MobileUpdateCheck } from "@shared/mobileApi";
import type { SavesPageState } from "./appHistory";
import { showNotice } from "./editNotice";
import { useEpubs, useFailedEpubs } from "./epubs";
import { EpubRow } from "./EpubSheet";
import { Icons } from "./icons";
import { useSeenJobs } from "./JobsPage";
import { defaultPcSearch, lookupPcWork, pcErrorMessage, searchPcWorks, type PcConnectionStatus, type PcWork } from "./pcApi";
import { useReadingMark } from "./readingMarks";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { targetName, type SaveTarget } from "@shared/saveState";
import { requestSaves, saveTargetsFrom, savedWorkIds } from "./saveRequests";
import { BusyRow, FailedRow, Onward, PermissionSheet, ReconnectSheet, UnsentRow, useJobGroups, useSaveActions } from "./saveJobs";
import { connectedShelf, connectedShelfKey } from "./shelf";
import { Sheet } from "./Sheet";
import { nativeBrowser, setSourcePage, sourceHome, type BrowserSource } from "./sourceBrowser";
import { saveRequestsKey, useSaveRequests, useUpdateCheck } from "./useSaveRequests";
import { WorkThumbnail } from "./WorkThumbnail";

const count = (value: number) => formatNumber(value);
/** 失敗を続けて並べる数。それより多ければ処理状況で見る。 */
const SHOWN_FAILURES = 2;
/** 書き出した本を並べる数。それより多ければ処理状況で見る。 */
const SHOWN_EPUBS = 3;
const RECENT = 12;

type SourceList = { source: BrowserSource; label: string; url: string };
const LISTS: SourceList[] = [
  { source: "pixiv", label: "フォロー新着", url: "https://www.pixiv.net/novel/bookmark_new.php" },
  { source: "fanbox", label: "新着の投稿", url: sourceHome.fanbox },
  { source: "pixiv", label: "ブックマーク", url: "https://www.pixiv.net/novel/bookmark.php" },
];
const MORE_LISTS: SourceList[] = [
  { source: "pixiv", label: "おすすめ", url: sourceHome.pixiv },
  { source: "pixiv", label: "ランキング", url: "https://www.pixiv.net/novel/ranking.php" },
];

/** 貼り付けるときだけクリップボードを読む。アプリの中ではネイティブの側から受け取る。 */
async function pasted(): Promise<string> {
  const bridge = (window as Window & { piepAndroidClipboard?: { read?: () => string | null } }).piepAndroidClipboard;
  if (bridge?.read) return bridge.read() ?? "";
  try { return await navigator.clipboard.readText(); } catch { return ""; }
}

/** 自動保存の今の様子を一行にする。 */
export function checkSummary(data: MobileUpdateCheck): { text: string; tone?: "busy" | "saved" | "failed" } {
  const runs = data.last?.runs ?? [];
  if (data.checking) {
    const [done, all] = [runs.reduce((sum, run) => sum + run.processed, 0), runs.reduce((sum, run) => sum + run.totals, 0)];
    return { text: all ? `確認中 ${count(done)} / ${count(all)}` : "確認中", tone: "busy" };
  }
  const cut = runs.find((run) => run.status === "auth_required");
  if (cut) return { text: `${providerLabel(cut.source)}の接続が切れています`, tone: "failed" };
  if (runs.some((run) => run.status === "failed")) return { text: "確認できませんでした", tone: "failed" };
  if (!data.last) return { text: data.sources.length ? "まだ確認していません" : "取得元に接続していません" };
  const saved = runs.reduce((sum, run) => sum + run.saved, 0);
  return saved ? { text: `${count(saved)}作品を保存しました`, tone: "saved" } : { text: "新しい作品はありませんでした" };
}

/**
 * 作品の保存の入口。URL を貼るか、取得元の一覧から選ぶ。進んでいる処理と、最近保存した作品もここに出す。
 * 取り込むのはサーバーで、携帯は頼むだけなので、アプリを閉じても進む。
 */
export function SavePage({ page, status, onSharedDone, onOpenWork, onOpenDetail, onOpenList, onOpenPage, onShowJobs, onShowUpdates, onShowLibrary, onShowSettings }: {
  page: SavesPageState;
  status: PcConnectionStatus | null;
  /** 共有で受け取った文字列を履歴に残さない。戻ってきたときに同じ作品をまた頼む形にしないため。 */
  onSharedDone: () => void;
  onOpenWork: (work: PcWork, opening?: ReaderOpening) => void;
  onOpenDetail: (work: PcWork) => void;
  onOpenList: (source: BrowserSource) => void;
  onOpenPage: (source: BrowserSource, url: string) => void;
  onShowJobs: () => void;
  onShowUpdates: () => void;
  onShowLibrary: () => void;
  onShowSettings: () => void;
}) {
  const [text, setText] = useState("");
  const [asked, setAsked] = useState<{ text: string; shared: boolean } | null>(page.shared && { text: page.shared.text, shared: true });
  const [more, setMore] = useState(false);
  const [permission, setPermission] = useState(false);
  const [reconnect, setReconnect] = useState<string | null>(null);
  const received = useRef(page.shared?.at);
  useEffect(() => {
    if (!page.shared || page.shared.at === received.current) return;
    received.current = page.shared.at;
    setAsked({ text: page.shared.text, shared: true });
  }, [page.shared]);

  const { shelf, list, data } = useSaveRequests();
  const { data: check } = useUpdateCheck();
  const epubs = useEpubs();
  const groups = useJobGroups(data);
  const failedJobs = groups.failed.length + useFailedEpubs();
  const actions = useSaveActions(onOpenDetail);
  useSeenJobs(data);
  const allowed = data?.allowed === true;
  const recent = useQuery({ queryKey: ["recent-saves", connectedShelfKey()], queryFn: () => searchPcWorks({ ...defaultPcSearch, sort: "saved:desc" }, null, null, null, RECENT), enabled: shelf !== null });
  const today = useQuery({ queryKey: ["recent-saves", "today", connectedShelfKey()], queryFn: () => searchPcWorks({ ...defaultPcSearch, sort: "saved:desc", dateFrom: calendarDate(new Date()) }, null, null, null, 1), enabled: shelf !== null, select: (found) => found.totalEstimate ?? 0 }).data ?? 0;

  const submit = (event: FormEvent) => { event.preventDefault(); if (text.trim()) setAsked({ text, shared: false }); };
  const paste = async () => {
    const copied = (await pasted()).trim();
    if (!copied) { showNotice("コピーした文字がありません"); return; }
    setText(copied);
    setAsked({ text: copied, shared: false });
  };
  const closeAsk = () => { if (asked?.shared) onSharedDone(); setAsked(null); };
  const openList = ({ source, url }: SourceList) => { setSourcePage(source, url); setMore(false); onOpenList(source); };
  const canBrowse = allowed && nativeBrowser() !== null;
  const summary = check && checkSummary(check);
  const cutOff = groups.failed.filter((item) => item.reason === "auth_required" && item.source === reconnect);
  const hidden = groups.failed.length - SHOWN_FAILURES;

  const notice = !status?.paired ? { text: "サーバーに登録すると保存できます", action: "設定を開く", run: onShowSettings }
    : !shelf ? { text: "サーバーに接続できません", action: "設定を開く", run: onShowSettings }
      : list.error && !data ? { text: pcErrorMessage(list.error), action: "再試行", run: () => void list.refetch() }
        : data && !allowed ? { text: "この端末からは作品を保存できません", action: "許可の方法", run: () => setPermission(true) } : null;

  return <div className="save-page">
    <header className="save-head"><h1 className="settings-title">保存</h1><MoreLink onClick={onShowJobs}>{failedJobs > 0 && <span className="count-badge" aria-label={`失敗 ${failedJobs}件`}>{failedJobs}</span>}処理状況</MoreLink></header>
    <div className="save-columns">
      <div className="save-ways">
        {notice ? <div className="save-url" role="status"><Icons.warning className="save-url-warn" aria-hidden="true" /><p>{notice.text}</p><button type="button" className="text-button" onClick={notice.run}>{notice.action}</button></div>
          : <form className="save-url" onSubmit={submit}>
            <Icons.link aria-hidden="true" />
            <input type="text" inputMode="url" enterKeyHint="go" aria-label="作品ページのURL" placeholder="作品ページのURL" value={text} maxLength={4000} autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(event) => setText(event.target.value)} />
            {text.trim() ? <button type="submit" className="text-button" disabled={!allowed}>確認</button> : <button type="button" className="text-button" disabled={!allowed} onClick={() => void paste()}>貼り付け</button>}
          </form>}
        <div className="save-lists">
          {LISTS.map((item) => <button type="button" key={item.label} disabled={!canBrowse} onClick={() => openList(item)}><ProviderMark provider={item.source} compact /><span>{item.label}</span></button>)}
          <button type="button" disabled={!canBrowse} onClick={() => setMore(true)}><Icons.more aria-hidden="true" /><span>ほかの一覧</span></button>
        </div>
        {(shelf || epubs.length > 0) && <ul className="job-list">
          {shelf && <li><button type="button" className="job-row job-row--link" onClick={onShowUpdates}>
            <span className="job-mark"><Icons.updates aria-hidden="true" /></span>
            <span className="job-text"><span className="job-title"><strong>自動保存</strong></span><span className="job-state"><b data-tone={summary?.tone}>{summary?.text ?? "読み込んでいます"}</b>{check?.last && !check.checking && summary?.tone !== "failed" && <span>{dayTime(check.last.startedAt)}</span>}</span></span>
            {check?.next && !check.checking && <span className="job-next">次回<br />{dayTime(check.next)}ごろ</span>}
            <Onward />
          </button></li>}
          {epubs.slice(0, SHOWN_EPUBS).map((item) => <EpubRow key={item.requestId} item={item} />)}
          {epubs.length > SHOWN_EPUBS && <li><button type="button" className="job-more" onClick={onShowJobs}>ほか{epubs.length - SHOWN_EPUBS}冊のEPUBを見る</button></li>}
          {groups.unsent.length > 0 && <UnsentRow items={groups.unsent} actions={actions} />}
          {groups.busy.length > 0 && <BusyRow items={groups.busy} actions={actions} />}
          {groups.failed.slice(0, SHOWN_FAILURES).map((item) => <FailedRow key={item.requestId} item={item} actions={actions} onReconnect={setReconnect} onOpenPage={onOpenPage} />)}
          {hidden > 0 && <li><button type="button" className="job-more" onClick={onShowJobs}>ほか{hidden}件の失敗を見る</button></li>}
        </ul>}
      </div>
      <section className="save-recent" aria-label="最近保存した作品">
        <div className="job-head"><h2>最近保存した作品</h2>{today > 0 && <small>今日 {count(today)}作品</small>}<div><MoreLink disabled={!shelf} onClick={onShowLibrary}>ライブラリで見る</MoreLink></div></div>
        {recent.data?.items.length ? <ul className="job-list">{recent.data.items.map((work) => <li key={work.id} className="recent-row">
          <button type="button" className="recent-open" onClick={() => onOpenDetail(work)}>
            <span className="recent-cover"><WorkThumbnail work={work} /></span>
            <span className="job-text"><strong className="recent-title">{work.title}</strong><span className="recent-facts"><span>{work.authorName}</span><ProviderMark provider={work.source} compact /><span>{dayTime(work.savedAt)}</span></span></span>
          </button>
          <ReadButton work={work} onOpen={onOpenWork} />
        </li>)}</ul>
          : <p className="save-empty">{recent.data ? "保存した作品が、ここに並びます" : !shelf ? "接続すると、保存した作品が表示されます" : recent.error ? pcErrorMessage(recent.error) : "読み込んでいます"}</p>}
      </section>
    </div>
    {asked && <SaveSheet key={asked.text} text={asked.text} shared={asked.shared} blocked={notice?.text ?? null} onClose={closeAsk} onSent={() => { setText(""); closeAsk(); }} onOpenDetail={(work) => { closeAsk(); onOpenDetail(work); }} />}
    {more && <Sheet title="ほかの一覧" onClose={() => setMore(false)} className="lists-sheet">{MORE_LISTS.map((item) => <button type="button" key={item.label} onClick={() => openList(item)}><ProviderMark provider={item.source} compact /><span>{item.label}</span><Onward /></button>)}</Sheet>}
    {permission && <PermissionSheet status={status} onCheck={() => void list.refetch()} onClose={() => setPermission(false)} />}
    {reconnect && <ReconnectSheet source={reconnect} onClose={() => setReconnect(null)} onRetry={cutOff.length ? () => void actions.retry(cutOff) : undefined} />}
  </div>;
}

/** 貼り付けた・共有された URL の作品を見せ、押されたときだけ保存を頼む。 */
function SaveSheet({ text, shared, blocked, onClose, onSent, onOpenDetail }: { text: string; shared: boolean; blocked: string | null; onClose: () => void; onSent: () => void; onOpenDetail: (work: PcWork) => void }) {
  const queryClient = useQueryClient();
  const shelfKey = connectedShelfKey();
  const [targets] = useState(() => saveTargetsFrom(text));
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const keys = targets.map(({ source, sourceId }) => `${source}:${sourceId}`);
  const found = useQuery({
    queryKey: ["save-target", shelfKey, ...keys],
    queryFn: async () => {
      const shelf = connectedShelf()!;
      if (targets.length === 1) return { work: await lookupPcWork(targets[0].source, targets[0].sourceId).catch(() => null), saved: new Set<string>() };
      const lists = await Promise.all((["pixiv", "fanbox"] as const).map(async (source) => {
        const ids = targets.filter((target) => target.source === source).map((target) => target.sourceId);
        return ids.length ? (await savedWorkIds(shelf, source, ids)).map((id) => `${source}:${id}`) : [];
      }));
      return { work: null, saved: new Set(lists.flat()) };
    },
    enabled: shelfKey !== null && targets.length > 0,
    retry: false,
  });
  const saved = found.data?.work ?? null;
  const unsaved = targets.filter((_, index) => !found.data?.saved.has(keys[index]));
  const checking = found.isPending && found.fetchStatus !== "idle";

  const send = async (wanted: SaveTarget[], done: string) => {
    const library = connectedShelf();
    if (!library || sending) return;
    setSending(true);
    setProblem(null);
    try {
      const { refused, waiting, message } = await requestSaves(library, wanted);
      if (refused.length) { setProblem(refused[0].message); return; }
      showNotice(waiting && message ? message : done, waiting > 0);
      onSent();
    } catch (error) {
      setProblem(pcErrorMessage(error));
    } finally {
      setSending(false);
      void queryClient.invalidateQueries({ queryKey: [saveRequestsKey] });
    }
  };

  const [first] = targets;
  const off = sending || blocked !== null;
  return <Sheet title={shared ? "共有された作品を保存" : "作品を保存"} className="save-sheet" onClose={onClose} footer={!first || checking ? undefined
    : saved ? <><button type="button" className="secondary-button" disabled={off} onClick={() => void send(targets, "改稿の確認を始めました")}>改稿を確認</button><button type="button" className="primary-button" onClick={() => onOpenDetail(saved)}>作品を開く</button></>
      : <button type="button" className="primary-button" disabled={off || !unsaved.length} onClick={() => void send(unsaved, `${count(unsaved.length)}作品の保存を始めました`)}>{unsaved.length ? `${count(unsaved.length)}作品を保存` : "すべて保存済み"}</button>}>
    {(problem ?? (first && blocked)) && <p className="inline-alert" role="alert">{problem ?? blocked}</p>}
    {!first ? <div className="save-sheet-empty"><Icons.failure aria-hidden="true" /><h3>このURLの作品は保存できません</h3><p>保存できるのは、pixivの小説とFANBOXの投稿です。</p></div>
      : checking ? <div className="save-sheet-empty" role="status"><p>作品を確認しています</p></div>
        : targets.length > 1 ? <ul className="job-list save-sheet-list">{targets.map((target, index) => <li key={keys[index]} className="job-row"><span className="job-mark"><ProviderMark provider={target.source} compact /></span><div className="job-text"><p className="job-title"><strong>{targetName(target)}</strong></p></div>{found.data?.saved.has(keys[index]) && <span className="job-next">保存済み</span>}</li>)}</ul>
          : <div className="save-sheet-work">{saved ? <span className="save-sheet-cover"><WorkThumbnail work={saved} /></span> : <span className="job-mark"><ProviderMark provider={first.source} compact /></span>}
            <div className="job-text"><strong className="recent-title">{saved?.title ?? targetName(first)}</strong>{saved && <span className="recent-facts"><span>{saved.authorName}</span><ProviderMark provider={saved.source} compact /></span>}<span className="recent-facts">{saved ? `保存済み・${dayTime(saved.savedAt)}` : "未保存"}</span></div>
          </div>}
  </Sheet>;
}

/** 読書中なら「続き」。作品カードと同じ呼び方にする。 */
function ReadButton({ work, onOpen }: { work: PcWork; onOpen: (work: PcWork, opening?: ReaderOpening) => void }) {
  const mark = useReadingMark(work);
  const label = mark === undefined || mark === "finished" ? "読む" : "続き";
  return <button type="button" className="secondary-button" aria-label={`${work.title}${label === "続き" ? "の続き" : ""}を読む`} onClick={() => onOpen(work, "body")}>{label}</button>;
}
