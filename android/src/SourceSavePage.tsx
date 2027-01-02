import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { providerLabel } from "@shared/brand/providers";
import { listReadCount, listReadLabel, readListPages, type ListReadStop } from "@shared/pageListReader";
import { nextPagedListUrl } from "@shared/pagedList";
import { Icons } from "./icons";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { pcErrorMessage } from "./pcApi";
import { ListRangeSheet, loadListRange, saveListRange } from "./ListRangeSheet";
import { saveState, type SaveTone } from "@shared/saveState";
import { requestSaves, savedWorkIds } from "./saveRequests";
import { isSourcePage, MAX_PAGE_WORKS, nativeBrowser, onBrowserState, readPageWorks, sourceHome, openSource, type BrowserSource, type BrowserState, type PageWork, type PageWorks } from "./sourceBrowser";
import { saveRequestsKey, useSaveRequests } from "./useSaveRequests";

/** ページと候補を横に並べられる幅。 */
const SIDE_BY_SIDE = 760;
const SOURCES: BrowserSource[] = ["pixiv", "fanbox"];

/** 続きのページを読み終えた、または止まった理由。 */
const stopText: Record<ListReadStop, string> = {
  complete: "", end: "この先に作品が無いので止めました。", saved: "保存済みだけのページに着いたので止めました。",
  moved: "別のページへ移ったので止めました。", cancelled: "途中で止めました。", full: `一度に読めるのは${MAX_PAGE_WORKS}作品までです。残りは、保存してから読み取ってください。`,
};

/**
 * 取得元のページをアプリの中で開き、表示中の一覧から作品を選んで、サーバーにまとめて保存を頼む。
 * 読むのは表示中のページと、利用者が指定した範囲のページで、保存はサーバーが預かっている接続で行う。
 */
export function SourceSavePage({ source, covered, onSource, onOpenRequests }: {
  source: BrowserSource;
  /** 引き出しや作品の面が上に開いている。重ねた WebView はそれらより手前に出るので隠す。 */
  covered: boolean;
  onSource: (source: BrowserSource) => void;
  onOpenRequests: () => void;
}) {
  const queryClient = useQueryClient();
  const { shelf, list, data } = useSaveRequests();
  const browser = nativeBrowser();
  const root = useRef<HTMLDivElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  const [state, setState] = useState<BrowserState | null>(null);
  const [works, setWorks] = useState<PageWork[]>([]);
  const [saved, setSaved] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [panel, setPanel] = useState(false);
  const [busy, setBusy] = useState<"read" | "send" | null>(null);
  const [range, setRange] = useState(loadListRange);
  const [rangeOpen, setRangeOpen] = useState(false);
  const [progress, setProgress] = useState<{ page: number; pages: number; works: number } | null>(null);
  const reading = useRef<{ cancelled: boolean } | null>(null);
  const url = useRef("");
  url.current = state?.failed ? "" : state?.url ?? "";
  const [notice, setNotice] = useState<{ text: string; problem: boolean; unanswered?: boolean } | null>(null);

  const usable = shelf !== null && data?.allowed === true && browser !== null;
  const visible = usable && !covered && !rangeOpen && (wide || !panel) && !state?.failed;

  // ページの中のリンクや「戻る」でもう一方の取得元へ移ったら、読み取る取得元も合わせる。
  const changeSource = useRef(onSource);
  changeSource.current = onSource;
  useEffect(() => onBrowserState((next) => {
    setState(next);
    const other = SOURCES.find((id) => id !== source && !next.failed && isSourcePage(id, next.url));
    if (other) changeSource.current(other);
  }), [source]);

  useEffect(() => { if (usable) openSource(source); }, [source, usable]);

  // 送り直しが届いたら、返事が無かったという知らせを下げる。
  const unsentCount = data?.waiting.length;
  useEffect(() => { if (unsentCount === 0) setNotice((old) => old?.unanswered ? null : old); }, [unsentCount]);

  const place = useCallback(() => {
    const element = root.current;
    if (element) setWide(element.clientWidth >= SIDE_BY_SIDE);
    const rect = slot.current?.getBoundingClientRect();
    if (!rect || !browser) return;
    // 文字を打つ間は、キーボードの上までに縮める。
    const keyboard = Number.parseFloat(document.documentElement.style.getPropertyValue("--piep-visual-viewport-bottom-inset")) || 0;
    const bottom = Math.min(rect.bottom, window.innerHeight - keyboard);
    const scale = window.devicePixelRatio || 1;
    browser.place(Math.round(rect.left * scale), Math.round(rect.top * scale), Math.round(rect.width * scale), Math.round(Math.max(0, bottom - rect.top) * scale));
  }, [browser]);

  useEffect(() => {
    if (!usable) return;
    place();
    const observer = new ResizeObserver(place);
    for (const element of [root.current, slot.current]) if (element) observer.observe(element);
    window.addEventListener("resize", place);
    window.addEventListener("piep-keyboard", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("piep-keyboard", place);
    };
  }, [place, usable, panel, wide]);

  useEffect(() => {
    if (!visible || !browser) return;
    browser.show(true);
    return () => browser.show(false);
  }, [visible, browser]);

  // 戻る: 候補を閉じる → 取得元のページを戻る → アプリの前の画面。
  useEffect(() => {
    const backWindow = window as Window & { piepAndroidSourceBack?: () => boolean };
    backWindow.piepAndroidSourceBack = () => {
      if (covered) return false;
      if (panel && !wide) { setPanel(false); return true; }
      if (!usable || !state?.back) return false;
      browser?.back();
      return true;
    };
    return () => { delete backWindow.piepAndroidSourceBack; };
  }, [covered, panel, wide, usable, state?.back, browser]);

  const { requests, unsent } = useMemo(() => ({
    requests: new Map((data?.items ?? []).filter((item) => item.source === source).map((item) => [item.sourceId, item])),
    unsent: new Set((data?.waiting ?? []).filter((item) => item.source === source).map((item) => item.sourceId)),
  }), [data, source]);
  /** この作品の今の様子。`open` は頼めること。印の要らない作品は null。 */
  const stateOf = ({ sourceId }: PageWork): { label: string; tone: SaveTone; open: boolean } | null => {
    if (unsent.has(sourceId)) return { label: "未送信", tone: "busy", open: false };
    const request = requests.get(sourceId);
    if (request) {
      const { label, tone, retry } = saveState(request);
      return { label, tone, open: retry };
    }
    return saved.has(sourceId) ? { label: "保存済み", tone: "saved", open: false } : null;
  };
  const selectable = (work: PageWork) => stateOf(work)?.open !== false;
  const chosen = works.filter((work) => selected.has(work.sourceId) && selectable(work));

  const stopReading = () => { if (reading.current) reading.current.cancelled = true; };
  // 画面を離れたり取得元を替えたりしたら、続きのページを開かない。
  useEffect(() => stopReading, [source]);

  const paged = state !== null && !state.failed && nextPagedListUrl(state.url) !== null;
  const pages = paged ? listReadCount(range) : 1;
  const rangeLabel = paged ? listReadLabel(range) : null;

  const read = async () => {
    if (busy) return;
    const run = { cancelled: false };
    reading.current = run;
    setBusy("read");
    setNotice(null);
    const found = new Map<string, PageWork>();
    const known = new Set<string>();
    const asked = new Set<string>();
    let current: string | null = null;
    try {
      const { stop, pagesRead, truncated } = await readListPages(paged ? range : { ...range, range: false, pages: 1 }, {
        read: async () => {
          const page: PageWorks | null = await readPageWorks(source);
          if (!page) return { url: "", works: [], truncated: false };
          const ids = page.works.map((work) => work.sourceId).filter((id) => !asked.has(id));
          if (shelf && ids.length) for (const id of await savedWorkIds(shelf, source, ids)) known.add(id);
          for (const id of ids) asked.add(id);
          current = page.current;
          return { url: page.url, truncated: page.truncated, works: page.works.map((work) => ({ ...work, saved: known.has(work.sourceId) })) };
        },
        currentUrl: async () => url.current,
        navigate: async (next) => { browser?.open(next); },
        wait: (milliseconds) => new Promise((resolve) => window.setTimeout(resolve, milliseconds)),
        cancelled: () => run.cancelled,
        limit: MAX_PAGE_WORKS,
        onPage: (page, done, total) => {
          for (const { sourceId, title, author } of page.works) if (found.size < MAX_PAGE_WORKS && !found.has(sourceId)) found.set(sourceId, { source, sourceId, title, author });
          if (pages > 1) setProgress({ page: done, pages, works: total });
        },
      });
      if (!pagesRead) {
        if (stop !== "cancelled") setNotice({ text: range.range && paged ? "指定したページに作品が見つかりません。ページの番号を確かめてください。" : "このページに作品が見つかりません。一覧が表示されてから、もう一度読み取ってください。", problem: true });
        return;
      }
      const list = [...found.values()];
      setSaved(known);
      setWorks(list);
      // 作品のページではその作品だけを、一覧ではまだ保存していないものを選んでおく。
      setSelected(new Set(list.map((work) => work.sourceId).filter((id) => !known.has(id) && (!current || current === id))));
      setPanel(true);
      if (truncated) setNotice({ text: `先頭の${list.length}作品を読み取りました。残りは、保存してからもう一度読み取ってください。`, problem: false });
      else if (stop === "full" || (pages > 1 && stopText[stop])) setNotice({ text: `${pagesRead}ページから${list.length}作品を読み取りました。${stopText[stop]}`, problem: false });
    } catch (error) {
      setNotice({ text: pcErrorMessage(error), problem: true });
    } finally {
      if (reading.current === run) reading.current = null;
      setProgress(null);
      setBusy(null);
    }
  };

  const send = async () => {
    if (!shelf || busy || !chosen.length) return;
    setBusy("send");
    setNotice(null);
    try {
      const { accepted, refused, waiting, message } = await requestSaves(shelf, chosen);
      if (refused.length) setNotice({ text: `${refused.length}作品を保存できません。${refused[0].message}`, problem: true });
      else if (waiting) setNotice({ text: `${message ?? "サーバーから応答がありません。"}（${waiting}作品）`, problem: true, unanswered: true });
      else setNotice({ text: `${accepted}作品の保存を始めました。アプリを閉じても続きます。`, problem: false });
      const failed = new Set(refused.map((item) => item.sourceId));
      setSelected(failed);
    } catch (error) {
      setNotice({ text: pcErrorMessage(error), problem: true });
    } finally {
      setBusy(null);
      void queryClient.invalidateQueries({ queryKey: [saveRequestsKey] });
    }
  };

  const toggle = (id: string) => setSelected((old) => {
    const next = new Set(old);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  if (!usable) {
    const reason = !shelf ? "サーバーに接続すると使えます。"
      : list.error && !data ? pcErrorMessage(list.error)
        : !data ? "読み込んでいます。"
          : !data.allowed ? "この端末からは作品を保存できません。デスクトップ版の「設定」の「サーバー」で、この端末の「保存」にチェックを付けてください。"
            : "取得元のページは、携帯のアプリで開けます。";
    return <div className="settings-page source-blocked">
      <h1 className="settings-title">{providerLabel(source)}から保存</h1>
      <section className="settings-card"><p className="save-note">{reason}</p>
        {shelf && list.error && !data && <div className="settings-actions"><button type="button" className="secondary-button" disabled={list.isFetching} onClick={() => void list.refetch()}>再試行</button></div>}
      </section>
    </div>;
  }

  const onSourcePage = state ? isSourcePage(source, state.url) : false;
  const host = (() => { try { return new URL(state?.url ?? "").hostname; } catch { return ""; } })();
  const rangeButton = paged && <button type="button" className="secondary-button source-range" aria-haspopup="dialog" disabled={busy !== null} onClick={() => setRangeOpen(true)}>{rangeLabel ?? "1ページ"}</button>;
  const readButton = busy === "read" && pages > 1 ? <button type="button" className="danger-button" onClick={stopReading}>中止</button> : <button type="button" className="primary-button" disabled={!onSourcePage || state?.failed || busy !== null} onClick={() => void read()}><Icons.search aria-hidden="true" />{busy === "read" ? "読み取り中" : "作品を読み取る"}</button>;
  const showPanel = wide || panel;

  return <div className="source-page" ref={root}>
    <div className="source-bar">
      <button type="button" className="source-icon" aria-label="ページを戻る" disabled={!state?.back} onClick={() => browser?.back()}><Icons.back aria-hidden="true" /></button>
      <button type="button" className="source-icon" aria-label="ページを進む" disabled={!state?.forward} onClick={() => browser?.forward()}><Icons.forward aria-hidden="true" /></button>
      <button type="button" className="source-icon" aria-label="ページを読み込み直す" onClick={() => state?.failed ? browser?.open(state.url || sourceHome[source]) : browser?.reload()}><Icons.retry aria-hidden="true" /></button>
      <span className="source-host" data-loading={(state?.loading && !state.failed) || undefined}>{state?.loading && !state.failed ? "読み込んでいます" : host}</span>
      <div className="source-switch" role="group" aria-label="取得元">
        {SOURCES.map((id) => <button type="button" key={id} aria-label={providerLabel(id)} aria-pressed={id === source} className={id === source ? "selected" : ""} onClick={() => onSource(id)}><ProviderMark provider={id} compact /></button>)}
      </div>
    </div>
    <div className="source-body">
      <div className="source-view" ref={slot} hidden={!wide && panel}>
        {state?.failed && <div className="source-failed"><p className="save-note">ページを開けませんでした。</p><button type="button" className="secondary-button" onClick={() => browser?.open(state.url || sourceHome[source])}>再試行</button></div>}
      </div>
      {showPanel && <section className="source-panel" aria-label="保存候補">
        <div className="source-panel-head">
          <div><h2>保存候補</h2><span>{works.length ? `${works.length}作品のうち${chosen.length}作品を選択` : "表示中の一覧から作品を読み取れます"}</span></div>
          {works.length > 0 && <div className="source-panel-actions">
            <button type="button" className="secondary-button" onClick={() => setSelected(new Set(works.filter(selectable).map((work) => work.sourceId)))}>すべて選択</button>
            <button type="button" className="secondary-button" onClick={() => setSelected(new Set())}>解除</button>
          </div>}
        </div>
        <ul className="source-works">
          {works.map((work) => {
            const now = stateOf(work);
            const enabled = selectable(work);
            return <li key={work.sourceId}><label className={enabled && selected.has(work.sourceId) ? "source-work selected" : "source-work"}>
              <input type="checkbox" checked={enabled && selected.has(work.sourceId)} disabled={!enabled} onChange={() => toggle(work.sourceId)} />
              <span className="source-work-text"><strong>{work.title || `ID ${work.sourceId}`}</strong>{work.author && <small>{work.author}</small>}<small>ID {work.sourceId}</small></span>
              {now && <span className={`source-state source-state--${now.tone}`}>{now.label}</span>}
            </label></li>;
          })}
        </ul>
      </section>}
    </div>
    <div className="source-foot">
      {/* いつも一行を取っておき、知らせが出ても上の一覧を動かさない。 */}
      {progress ? <p className="source-notice" role="status">{progress.page} / {progress.pages}ページ・{progress.works}作品を読み取りました</p>
        : notice ? <p className={notice.problem ? "source-notice problem" : "source-notice"} role={notice.problem ? "alert" : "status"}>{notice.text}</p>
        : <p className="source-notice">{works.length && showPanel ? "選んだ作品は、サーバーが順に保存します" : "作品の一覧を開いてから読み取ってください"}</p>}
      <div className="source-foot-actions">
        {!wide && panel
          ? <button type="button" className="secondary-button" onClick={() => setPanel(false)}>ページに戻る</button>
          : !wide && works.length > 0
            ? <button type="button" className="secondary-button" onClick={() => setPanel(true)}>候補 {works.length}作品</button>
            : <button type="button" className="secondary-button source-jobs" onClick={onOpenRequests}>処理状況</button>}
        {(wide || !panel) && rangeButton}
        {(wide || !panel) && readButton}
        {(wide || panel) && <button type="button" className="primary-button" disabled={!chosen.length || !data || busy !== null} onClick={() => void send()}><Icons.collect aria-hidden="true" />{busy === "send" ? "送信中" : chosen.length ? `${chosen.length}作品を保存` : "作品を保存"}</button>}
      </div>
    </div>
    {rangeOpen && <ListRangeSheet value={range} onClose={() => setRangeOpen(false)} onApply={(next) => { setRange(next); saveListRange(next); setRangeOpen(false); }} />}
  </div>;
}
