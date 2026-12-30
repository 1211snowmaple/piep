import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { providerLabel } from "@shared/brand/providers";
import { Icons } from "./icons";
import { ProviderMark } from "./ProviderMark";
import { pcErrorMessage } from "./pcApi";
import { requestSaves, savedWorkIds, saveState } from "./saveRequests";
import { isSourcePage, nativeBrowser, onBrowserState, readPageWorks, sourceHome, openSource, type BrowserSource, type BrowserState, type PageWork } from "./sourceBrowser";
import { saveRequestsKey, useSaveRequests } from "./useSaveRequests";

/** ページと候補を横に並べられる幅。 */
const SIDE_BY_SIDE = 760;
const SOURCES: BrowserSource[] = ["pixiv", "fanbox"];

/**
 * 取得元のページをアプリの中で開き、表示中の一覧から作品を選んで、サーバーにまとめて保存を頼む。
 * 読むのは表示中のページだけで、保存はサーバーが預かっている接続で行う。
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
  const [notice, setNotice] = useState<{ text: string; problem: boolean; unanswered?: boolean } | null>(null);

  const usable = shelf !== null && data?.allowed === true && browser !== null;
  const visible = usable && !covered && (wide || !panel) && !state?.failed;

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
  const stateOf = ({ sourceId }: PageWork): { label: string; tone: "saved" | "busy" | "attention"; open: boolean } | null => {
    if (unsent.has(sourceId)) return { label: "送り直し待ち", tone: "busy", open: false };
    const request = requests.get(sourceId);
    if (request) {
      const { label, active, retry } = saveState(request);
      if (active || request.status === "saved") return { label, tone: active ? "busy" : "saved", open: retry };
      return { label, tone: "attention", open: retry };
    }
    return saved.has(sourceId) ? { label: "保存済み", tone: "saved", open: false } : null;
  };
  const selectable = (work: PageWork) => stateOf(work)?.open !== false;
  const chosen = works.filter((work) => selected.has(work.sourceId) && selectable(work));

  const read = async () => {
    if (busy) return;
    setBusy("read");
    setNotice(null);
    try {
      const page = await readPageWorks(source);
      if (!page?.works.length) {
        setNotice({ text: "このページに作品が見つかりません。一覧が表示されてから、もう一度読み取ってください。", problem: true });
        return;
      }
      const known = shelf ? new Set(await savedWorkIds(shelf, source, page.works.map((work) => work.sourceId))) : new Set<string>();
      setSaved(known);
      setWorks(page.works);
      // 作品のページではその作品だけを、一覧ではまだ保存していないものを選んでおく。
      setSelected(new Set(page.works.map((work) => work.sourceId).filter((id) => !known.has(id) && (!page.current || page.current === id))));
      setPanel(true);
      if (page.truncated) setNotice({ text: `多いため、先頭の ${page.works.length} 件だけを読み取りました。`, problem: false });
    } catch (error) {
      setNotice({ text: pcErrorMessage(error), problem: true });
    } finally {
      setBusy(null);
    }
  };

  const send = async () => {
    if (!shelf || busy || !chosen.length) return;
    setBusy("send");
    setNotice(null);
    try {
      const { accepted, refused, waiting, message } = await requestSaves(shelf, chosen);
      if (refused.length) setNotice({ text: `${refused.length} 件は頼めませんでした。${refused[0].message}`, problem: true });
      else if (waiting) setNotice({ text: `${message ?? "サーバーの返事を受け取れませんでした。"}（${waiting} 件）`, problem: true, unanswered: true });
      else setNotice({ text: `${accepted} 件の保存を頼みました。アプリを閉じてもかまいません。`, problem: false });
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
    const reason = !shelf ? "サーバーのライブラリにつながっているときに使えます。"
      : list.error && !data ? pcErrorMessage(list.error)
        : !data ? "サーバーに確かめています。"
          : !data.allowed ? "この端末からは、まだ頼めません。デスクトップ版の「設定 → サーバー」の「作品の保存を頼める携帯」で、この端末を入れてください。"
            : "ページの表示は、携帯のアプリで使えます。";
    return <div className="settings-page source-blocked">
      <h1 className="settings-title">{providerLabel(source)}から保存</h1>
      <section className="settings-card"><p className="save-note">{reason}</p>
        {shelf && list.error && !data && <div className="settings-actions"><button type="button" className="secondary-button" disabled={list.isFetching} onClick={() => void list.refetch()}>もう一度確かめる</button></div>}
      </section>
    </div>;
  }

  const onSourcePage = state ? isSourcePage(source, state.url) : false;
  const host = (() => { try { return new URL(state?.url ?? "").hostname; } catch { return ""; } })();
  const readButton = <button type="button" className="primary-button" disabled={!onSourcePage || busy !== null} onClick={() => void read()}><Icons.search aria-hidden="true" />{busy === "read" ? "読み取っています" : "このページから読み取る"}</button>;
  const showPanel = wide || panel;

  return <div className="source-page" ref={root}>
    <div className="source-bar">
      <button type="button" className="source-icon" aria-label="ページを戻る" disabled={!state?.back} onClick={() => browser?.back()}><Icons.back aria-hidden="true" /></button>
      <button type="button" className="source-icon" aria-label="ページを進む" disabled={!state?.forward} onClick={() => browser?.forward()}><Icons.forward aria-hidden="true" /></button>
      <button type="button" className="source-icon" aria-label="ページを読み込み直す" onClick={() => state?.failed ? browser?.open(state.url || sourceHome[source]) : browser?.reload()}><Icons.retry aria-hidden="true" /></button>
      <span className="source-host" data-loading={state?.loading || undefined}>{state?.loading ? "読み込んでいます" : host}</span>
      <div className="source-switch" role="group" aria-label="取得元">
        {SOURCES.map((id) => <button type="button" key={id} aria-label={providerLabel(id)} aria-pressed={id === source} className={id === source ? "selected" : ""} onClick={() => onSource(id)}><ProviderMark source={id} compact /></button>)}
      </div>
    </div>
    <div className="source-body">
      <div className="source-view" ref={slot} hidden={!wide && panel}>
        {state?.failed && <div className="source-failed"><p className="save-note">ページを開けませんでした。</p><button type="button" className="secondary-button" onClick={() => browser?.open(state.url || sourceHome[source])}>もう一度開く</button></div>}
      </div>
      {showPanel && <section className="source-panel" aria-label="保存候補">
        <div className="source-panel-head">
          <div><h2>保存候補</h2><span>{works.length ? `${chosen.length} / ${works.length}件を選択` : "表示中の一覧から作品を読み取れます"}</span></div>
          {works.length > 0 && <div className="source-panel-actions">
            <button type="button" className="secondary-button" onClick={() => setSelected(new Set(works.filter(selectable).map((work) => work.sourceId)))}>すべて</button>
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
      {notice ? <p className={notice.problem ? "source-notice problem" : "source-notice"} role={notice.problem ? "alert" : "status"}>{notice.text}</p>
        : <p className="source-notice">{works.length && showPanel ? "選んだ作品は、サーバーが順に保存します。" : "一覧を開いてから読み取ります。"}</p>}
      <div className="source-foot-actions">
        {!wide && panel
          ? <button type="button" className="secondary-button" onClick={() => setPanel(false)}>ページに戻る</button>
          : !wide && works.length > 0
            ? <button type="button" className="secondary-button" onClick={() => setPanel(true)}>候補 {works.length} 件</button>
            : <button type="button" className="secondary-button" onClick={onOpenRequests}>頼んだ作品</button>}
        {(wide || !panel) && readButton}
        {(wide || panel) && <button type="button" className="primary-button" disabled={!chosen.length || !data || busy !== null} onClick={() => void send()}><Icons.collect aria-hidden="true" />{busy === "send" ? "頼んでいます" : chosen.length ? `${chosen.length}件の保存を頼む` : "作品を選ぶ"}</button>}
      </div>
    </div>
  </div>;
}
