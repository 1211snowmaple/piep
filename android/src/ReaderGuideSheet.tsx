import { useEffect, useRef, type ReactNode } from "react";
import { formatNumber, dayTime } from "@shared/format";
import type { Bookmark } from "@shared/bookmarks";
import { Icons } from "./icons";
import type { PcOutlineEntry } from "./pcApi";
import type { ReaderFind, ReaderHit } from "./readerFind";

export type GuideTab = "outline" | "marks" | "find";

/** 一度に並べる一致の数。前後へ移るのは全部でできる。 */
const LISTED_HITS = 300;

/** 本文の中の行き先を選ぶ面。目次・しおり・検索。 */
export function ReaderGuideSheet({ tab, onTabChange, onClose, outline, currentPage, pageCount, onOutline, bookmarks, canMark, onMark, onBookmark, onRemoveBookmark, find, current, onHit, notice }: {
  tab: GuideTab;
  onTabChange: (tab: GuideTab) => void;
  onClose: () => void;
  outline: PcOutlineEntry[];
  currentPage: number;
  pageCount: number;
  onOutline: (entry: PcOutlineEntry) => void;
  bookmarks: Bookmark[];
  canMark: boolean;
  onMark: () => void;
  onBookmark: (bookmark: Bookmark) => void;
  onRemoveBookmark: (id: string) => void;
  find: ReaderFind;
  current: ReaderHit | null;
  onHit: (hit: ReaderHit) => void;
  /** この面を開いたまましたことの知らせ。面の外に出すと、幕の後ろで押せない。 */
  notice?: ReactNode;
}) {
  const active = tab === "outline" && !outline.length ? "marks" : tab;
  // 同じページに見出しがいくつあっても、読んでいるページの最後のものを今の章として示す。
  const currentEntry = outline.reduce<PcOutlineEntry | null>((found, entry) => entry.page - 1 <= currentPage ? entry : found, null);
  // 長い目次や一致でも、今いる所から選び始められるようにする。
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => { body.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: "center" }); }, [active]);
  const tabButton = (value: GuideTab, label: string) => <button type="button" role="tab" aria-selected={active === value} onClick={() => onTabChange(value)}>{label}</button>;

  return <div className="reader-sheet-layer">
    <button className="reader-sheet-scrim" type="button" onClick={onClose} aria-label="目次・しおり・検索を閉じる" />
    <aside className="reader-sheet reader-guide-sheet" role="dialog" aria-modal="true" aria-label="目次・しおり・検索">
      <span className="reader-sheet-grab" aria-hidden="true" />
      <header className="reader-sheet-header">
        <div className="reader-sheet-tabs" role="tablist" aria-label="表示する内容">
          {outline.length > 0 && tabButton("outline", "目次")}
          {tabButton("marks", "しおり")}
          {tabButton("find", "検索")}
        </div>
        <button type="button" className="reader-icon-button" onClick={onClose} aria-label="閉じる"><Icons.cancel aria-hidden="true" /></button>
      </header>
      {active === "find" && <div className="reader-find-field">
        <Icons.search aria-hidden="true" />
        {/* 開いたらすぐ打てるようにする。結果が残っているときは、鍵盤で隠さない。 */}
        <input autoFocus={!find.value} type="text" enterKeyHint="search" aria-label="本文内の検索語" placeholder="本文を検索" value={find.value} onChange={(event) => find.setValue(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur(); }} />
        {find.value && <button type="button" className="reader-icon-button" aria-label="検索語を消す" onClick={() => find.setValue("")}><Icons.cancel aria-hidden="true" /></button>}
      </div>}
      <div className="reader-sheet-body" ref={body}>
        {active === "outline" ? <ol className="reader-toc">
          {outline.map((entry) => <li key={`${entry.page}:${entry.index}`}><button type="button" aria-current={entry === currentEntry ? "true" : undefined} onClick={() => onOutline(entry)}><span className="reader-toc-title">{entry.title}</span>{pageCount > 1 && <span className="reader-toc-page">{entry.page}</span>}</button></li>)}
        </ol> : active === "marks" ? <>
          {bookmarks.length > 0 ? <ol className="reader-toc reader-marks">
            {bookmarks.map((bookmark) => <li key={bookmark.id}>
              <button type="button" onClick={() => onBookmark(bookmark)}><span className="reader-toc-title">{bookmark.excerpt || bookmark.label}<small>{bookmark.excerpt && `${bookmark.label}・`}{dayTime(bookmark.createdAt)}</small></span></button>
              <button type="button" className="reader-icon-button reader-mark-delete" aria-label={`${bookmark.excerpt || bookmark.label}のしおりを削除`} onClick={() => onRemoveBookmark(bookmark.id)}><Icons.delete aria-hidden="true" /></button>
            </li>)}
          </ol> : <GuideEmpty title="しおりはまだありません" text="読んでいる所に挟むと、ここから戻れます。" />}
          <button type="button" className="reader-mark-add" disabled={!canMark} onClick={onMark}><Icons.saveSearch aria-hidden="true" />しおりを挟む</button>
        </> : find.state === "idle" ? <GuideEmpty title="作品全体を検索" text="かな・カナ、全角・半角の違いは区別しません。" />
          : find.state === "searching" ? <p className="reader-find-status" role="status">検索しています</p>
            : find.state === "failed" ? <div className="reader-error" role="alert"><p>本文を検索できませんでした</p><button type="button" onClick={find.retry}>再試行</button></div>
              : find.hits.length === 0 ? <GuideEmpty title={`「${find.term}」は見つかりません`} text="かな・カナ、全角・半角の違いは区別しません。" />
                : <>
                  <p className="reader-find-status" role="status"><b>{formatNumber(find.hits.length)}件</b>{find.hits.length > LISTED_HITS && `先頭の${LISTED_HITS}件を表示しています`}</p>
                  <ol className="reader-toc reader-hits">
                    {find.hits.slice(0, LISTED_HITS).map((hit) => <li key={`${hit.page}:${hit.index}`}><button type="button" aria-current={current?.page === hit.page && current.index === hit.index ? "true" : undefined} onClick={() => onHit(hit)}><span className="reader-toc-title">{hit.before}<mark>{hit.match}</mark>{hit.after}</span>{pageCount > 1 && <span className="reader-toc-page">{hit.page + 1}</span>}</button></li>)}
                  </ol>
                </>}
      </div>
      {notice && <div className="reader-sheet-notice">{notice}</div>}
    </aside>
  </div>;
}

const GuideEmpty = ({ title, text }: { title: string; text: string }) => <div className="reader-guide-empty"><strong>{title}</strong><p>{text}</p></div>;
