import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { Icons } from "./icons";
import { WorkFavoriteButton } from "./FavoriteButton";
import { WorkWatchButton } from "./WatchButton";
import { pcErrorMessage, saveOfflineWork, type PcWork } from "./pcApi";
import { WorkThumbnail } from "./WorkThumbnail";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { MobileTagRow } from "./MobileTagRow";
import { entityCoverUrl, hasProfileImages, imageRecentlyFailed, NoProfileImage, savedEntityCoverUrl, SmoothImage } from "./images";
import { useAppNavigation } from "./appHistory";
import { displayDate, plainText } from "./workText";
import { WorkMenu } from "./WorkMenu";
import { readingStateLabel, useReadingMark, type ReadingState } from "./readingMarks";
import { useSavingWorks } from "./savingWorks";
import { useLongPress } from "./longPress";
import { WorkCardFrame } from "@shared/ui/WorkCardFrame";
import { splitSeriesTitle } from "@shared/workTitle";
import { formatNumber } from "@shared/format";

export function AuthorAvatar({ work, offline, offlineAuthorCover, snapshotGeneration }: { work: PcWork; offline: boolean; offlineAuthorCover: boolean; snapshotGeneration?: number }) {
  const src = offline
    ? offlineAuthorCover ? savedEntityCoverUrl(work.id, "people", snapshotGeneration ?? 0) : null
    : work.authorId ? entityCoverUrl("people", work.source, work.authorId) : null;
  const [failed, setFailed] = useState(() => imageRecentlyFailed(src));
  useEffect(() => { setFailed(imageRecentlyFailed(src)); }, [src]);
  // 作者が分かっていて画像が無い（引けなかった）ときだけ「画像なし」の絵。読み込み中は人型のまま。
  const noImage = Boolean(work.authorId) && hasProfileImages(work.source) && (!src || failed);
  return <span className="work-author-avatar" aria-hidden="true">{noImage ? <NoProfileImage /> : <Icons.person />}{src && !failed && <SmoothImage src={src} alt="" onFailed={() => setFailed(true)} />}</span>;
}

export type SavedState = { changed: boolean };

/**
 * 保存の状態と操作を一つの印にまとめる。デスクトップ版の EPUB の印と同じく、
 * 済んだものは色の付いた印、まだのものは灰色の押せる印にする。
 */
function CardSave({ work, state, onSaved, onProblem }: { work: PcWork; state: SavedState | null; onSaved?: () => void; onProblem: (message: string | null) => void }) {
  const saving = useSavingWorks().has(work.id);
  if (state && !state.changed && !saving) return <span className="card-action" data-tone="ok" role="img" aria-label="端末に保存済み"><Icons.confirm aria-hidden="true" /></span>;
  if (!onSaved) return null;
  const save = async () => {
    onProblem(null);
    try { await saveOfflineWork(work.id); onSaved(); }
    catch (error) { onProblem(pcErrorMessage(error)); }
  };
  const Icon = saving ? Icons.busy : state?.changed ? Icons.updates : Icons.saveOffline;
  const label = saving ? `${work.title}を保存しています` : state?.changed ? `${work.title}の端末の保存を更新` : `${work.title}を端末に保存`;
  return <button type="button" className="card-action" data-tone={state?.changed ? "warn" : undefined} data-busy={saving || undefined} disabled={saving} aria-label={label} onClick={() => void save()}><Icon aria-hidden="true" /></button>;
}

/** カードの余白を押したら読む。作者やタグなど中の操作はそれぞれの行き先を優先する。 */
export function isCardControl(target: EventTarget): boolean {
  return target instanceof Element && target.closest("button, a, input, select, summary") !== null;
}

/** 本文の抜き出しで、探した語に印を付ける。英字の大文字・小文字は区別しない。 */
function markTerms(text: string, terms: string[]): ReactNode[] {
  const words = terms.filter(Boolean).map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!words.length) return [text];
  return text.split(new RegExp(`(${words.join("|")})`, "giu")).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part);
}

/**
 * 並びと寸法はデスクトップ版と同じ骨組み（`shared/ui/WorkCardFrame.tsx`）が決める。
 * 差し込む部品だけが携帯のもの。カードを押すと読み、長押しか「その他」から作品の先頭を開く。
 */
export function WorkCard({ work, onRead, onDetail, offline = false, offlineAuthorCover = false, snapshotGeneration, savedState = null, onSaved, reading: given, prefix, omit, textHit, select }: {
  work: PcWork;
  /**
   * 作品を開く。カードの面からは、読みかけは続きの位置、まだ読んでいない作品は表紙とあらすじから。
   * 「読む」は読むと決めた操作なので、`"body"` を渡して本文から始める。
   */
  onRead: (opening?: "body") => void;
  /** 読みかけでも、作品の先頭（表紙とあらすじ）から開く。 */
  onDetail: () => void;
  offline?: boolean;
  offlineAuthorCover?: boolean;
  snapshotGeneration?: number;
  savedState?: SavedState | null;
  /** 渡すとカードから保存できる。サーバーにつながっているときだけ。端末内の一覧では、端末から削除した後に呼ぶ。 */
  onSaved?: () => void;
  /** どこまで読んだか。渡さなければ記録から出す。 */
  reading?: ReadingState;
  /** 並びの中の順や、保存したページ数。 */
  prefix?: string;
  /** 作者やシリーズの画面では、その名前を全カードで繰り返さない。 */
  omit?: "author" | "series";
  /** まとめて選んでいる間だけ渡す。カード全体が選ぶ面になり、中の操作は押せない。 */
  select?: { on: boolean; onToggle: () => void };
  /** 本文で見つかった箇所。押すとそのページを開く。 */
  textHit?: { snippet: string; page: number; pages: number; terms: string[]; onOpen: () => void };
}) {
  const navigation = useAppNavigation();
  const [problem, setProblem] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const recorded = useReadingMark(work);
  const reading = given ?? recorded;
  const press = useLongPress(onDetail);
  const excerpt = useMemo(() => work.excerpt ? plainText(work.excerpt).replace(/\s+/g, " ").trim() : "", [work.excerpt]);
  const browsable = navigation.canBrowseServer;
  const date = displayDate(work.sourceCreatedAt);
  const authorInner = <><AuthorAvatar work={work} offline={offline} offlineAuthorCover={offlineAuthorCover} snapshotGeneration={snapshotGeneration} /><span>{work.authorName}</span></>;

  const series = omit !== "series" ? work.seriesTitle : null;
  const split = splitSeriesTitle(work.title, work.seriesTitle);
  const midway = reading !== undefined && reading !== "finished";

  const frame = <WorkCardFrame
      cover={<button className="work-card-cover" type="button" tabIndex={-1} aria-label={`${work.title}を開く`} onClick={() => onRead()}><WorkThumbnail work={work} offline={offline} snapshotGeneration={snapshotGeneration} /></button>}
      series={series && (browsable && work.seriesId
        ? <button className="work-card__series" type="button" aria-label={`シリーズ ${series} を開く`} onClick={() => navigation.openEntity("series", work.source, work.seriesId!, series)}>{series}</button>
        : <span className="work-card__series">{series}</span>)}
      title={<button className="work-card__title" type="button" data-lines={series ? 2 : 3} onClick={() => onRead()} aria-label={`${work.title}を開く`}>{split.rest}</button>}
      author={omit !== "author" && (browsable && work.authorId
        ? <button className="work-card-author" type="button" aria-label={`作者 ${work.authorName} を開く`} onClick={() => navigation.openEntity("person", work.source, work.authorId, work.authorName)}>{authorInner}</button>
        : <span className="work-card-author">{authorInner}</span>)}
      provider={<ProviderMark provider={work.source} compact />}
      status={(prefix || reading !== undefined || work.currentVersion > 1) && <>
        {reading !== undefined && <span className="work-card__mark" data-tone={midway ? "reading" : undefined}>{readingStateLabel(reading)}</span>}
        {prefix && <span className="work-card__mark">{prefix}</span>}
        {work.currentVersion > 1 && <span className="work-card__mark">履歴 {work.currentVersion}版</span>}
      </>}
      summary={excerpt && !textHit ? <p>{excerpt}</p> : null}
      match={textHit && <button className="work-card-hit" type="button" aria-label={`本文の${textHit.page + 1}ページ目を開く`} onClick={textHit.onOpen}>
        <span className="work-card-hit-page">{textHit.page + 1}ページ目{textHit.pages > 1 ? `・ほか${textHit.pages - 1}ページ` : ""}</span>
        <span className="work-card-hit-text">{markTerms(textHit.snippet, textHit.terms)}</span>
      </button>}
      count={work.assetCount > 0 && <span className="work-card__count" title="画像と添付"><Icons.assets aria-hidden="true" />{formatNumber(work.assetCount)}</span>}
      tags={(work.tags?.length ?? 0) > 0 && <MobileTagRow tags={work.tags ?? []} onTag={browsable ? navigation.openTag : undefined} onMore={onDetail} />}
      facts={problem ? <p className="work-card-problem" role="alert">{problem}</p> : <>
        {date && <span className="work-card__fact" title="公開日"><Icons.publishedDate aria-hidden="true" />{date}</span>}
        <span className="work-card__fact" title="文字数"><Icons.textLength aria-hidden="true" />{formatNumber(work.textLength)}字</span>
      </>}
      actions={<div className="work-card__actions">
        <button className="work-card__read" type="button" aria-label={`${work.title}${midway ? "の続きを" : "を"}読む`} onClick={() => onRead("body")}><Icons.read aria-hidden="true" />{midway ? "続き" : "読む"}</button>
        <WorkFavoriteButton work={work} className="card-action" readOnly={offline} />
        <WorkWatchButton work={work} className="card-action" readOnly={offline} />
        {!offline && <CardSave work={work} state={savedState} onSaved={onSaved} onProblem={setProblem} />}
        <button className="card-action" type="button" onClick={() => setMenu(true)} aria-label={`${work.title}のその他の操作`} aria-haspopup="dialog" title="その他"><Icons.more aria-hidden="true" /></button>
      </div>}
    />;
  if (select) return <article className="work-card" data-selection-mode="">
    <div className="work-card__held" inert>{frame}</div>
    <button type="button" className="card-select" role="checkbox" aria-checked={select.on} data-checked={select.on || undefined} aria-label={`${work.title}を選択`} onClick={select.onToggle}><span className="card-select__ring"><Icons.confirm aria-hidden="true" /></span></button>
  </article>;
  return <>
    <article className="work-card" {...press} onClick={(event: MouseEvent) => { if (!isCardControl(event.target)) onRead(); }}>{frame}</article>
    {menu && <WorkMenu work={work} online={!offline && browsable} editable={!offline && browsable && navigation.canWriteFavorites} saved={savedState} onDetail={onDetail} onSaved={onSaved} onClose={() => setMenu(false)} />}
  </>;
}

export function WorkCardSkeleton() {
  return <div className="work-card work-card--skeleton" aria-hidden="true"><WorkCardFrame
    cover={<span className="skeleton-block skeleton-cover" />}
    title={<><span className="skeleton-block skeleton-line skeleton-line--short" /><span className="skeleton-block skeleton-line skeleton-line--title" /></>}
    provider={<span className="skeleton-block skeleton-line" />}
    tags={<span className="skeleton-block skeleton-line skeleton-line--tags" />}
    facts={<span className="skeleton-block skeleton-line skeleton-line--short" />}
  /></div>;
}
