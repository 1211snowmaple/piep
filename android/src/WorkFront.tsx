import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CONTENT_TYPE_LABELS } from "@shared/format";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { homePage, useAppNavigation } from "./appHistory";
import { CollectSheet } from "./CollectSheet";
import { WorkFavoriteButton } from "./FavoriteButton";
import { Icons } from "./icons";
import { defaultPcSearch, getPcMetadata, getPcWorkCollections, listOfflineWorks, sameSavedVersion, sameWork, saveOfflineWork, pcErrorMessage, type OfflineWork, type PcMetadata, type PcWork } from "./pcApi";
import { connectedShelfKey } from "./shelf";
import { WorkWatchButton } from "./WatchButton";
import { AuthorAvatar } from "./WorkCard";
import { WorkFacts, workFacts } from "./WorkFacts";
import { WorkImages } from "./WorkImages";
import { WorkMenu } from "./WorkMenu";
import { MissingImages, WorkHold, WorkNote } from "./WorkNotes";
import { WorkRevisions } from "./WorkRevisions";
import { WorkThumbnail } from "./WorkThumbnail";
import { splitSeriesTitle } from "@shared/workTitle";
import { plainText } from "./workText";

/**
 * 作品の扉。本文の前に置き、下へ送るとそのまま読み始められる。
 *
 * 詳細と本文を別の画面に分けない。表紙・題・作者・あらすじを読んで気に入ったら、指を止めずに
 * 続きを読める。読むと決めて開いたとき（カードの「読む」と次の話）は、ここを通らず本文から始まる。
 * 毎回は見ない物（コレクション・画像・変更の履歴）は一つに畳み、本文を遠ざけない。
 */
export function WorkFront({ work, metadata, snapshot, resuming, onRead, onSaved, onRemoved }: {
  work: PcWork;
  /** 棚の作品の詳しい情報。届くまでは一覧で知っている分だけを出す。 */
  metadata: PcMetadata | null;
  /** 端末に保存した作品として開いたとき。 */
  snapshot?: OfflineWork;
  /** 途中まで読んでいる。続きの位置へ送る主ボタンを出す。まだなら、すぐ下の本文へ送る小さな印だけにする。 */
  resuming: boolean;
  onRead: () => void;
  onSaved?: () => void;
  /** 開いている端末の保存を消した。 */
  onRemoved: () => void;
}) {
  const navigation = useAppNavigation();
  const browsable = navigation.canBrowseServer;
  const online = !snapshot;
  const editable = online && navigation.canWriteFavorites;
  // 本文を開くときに届いた情報から始め、画像を取り直したあとなどは引き直す。
  const live = useQuery({ queryKey: ["metadata", work.id], queryFn: () => getPcMetadata(work.id), initialData: metadata ?? undefined, enabled: online && metadata !== null, staleTime: Infinity }).data;
  const info = live && sameWork(live.work, work) ? live : metadata;
  const saves = useQuery({ queryKey: ["offline-works", "front", work.id], queryFn: listOfflineWorks, enabled: online });
  const saved = snapshot ?? saves.data?.find((item) => sameWork(item.work, work)) ?? null;
  const outdated = Boolean(online && saved && !sameSavedVersion(work, saved));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);

  const save = async () => {
    setSaving(true);
    setProblem(null);
    try { await saveOfflineWork(work.id); await saves.refetch(); onSaved?.(); }
    catch (error) { setProblem(pcErrorMessage(error)); }
    finally { setSaving(false); }
  };

  const people = snapshot ? snapshot.people : info?.people;
  const seriesList = snapshot ? snapshot.series : info?.series;
  const authors = people?.length ? people : work.authorId || work.authorName ? [{ source: work.source, key: work.authorId, role: "", displayName: work.authorName }] : [];
  const series = seriesList?.length ? seriesList : work.seriesTitle ? [{ source: work.source, key: work.seriesId ?? "", title: work.seriesTitle, contentOrder: null }] : [];
  const tags = work.tags ?? [];
  const saveLabel = saving ? "端末に保存しています" : outdated ? "端末の保存を更新" : "端末に保存";
  const SaveIcon = saving ? Icons.busy : outdated ? Icons.updates : Icons.saveOffline;

  return <section className="reader-front" aria-label="作品の詳細">
    <div className="detail-hero">
      <div className="detail-cover"><WorkThumbnail work={work} offline={!online} snapshotGeneration={snapshot?.savedAtMs} variant="detail" /></div>
      <div className="detail-heading">
        <div className="detail-labels"><ProviderMark provider={work.source} /><span>{CONTENT_TYPE_LABELS[work.contentType] ?? "作品"}</span>{work.edited && <span><Icons.edit aria-hidden="true" />編集版</span>}{snapshot && <span>端末に保存</span>}</div>
        {series.map((entry) => {
          const inner = <><span>{entry.title}</span>{entry.contentOrder != null && <small>第{entry.contentOrder}話</small>}</>;
          return browsable && entry.key
            ? <button key={`${entry.source}:${entry.key}`} type="button" className="detail-series" onClick={() => navigation.openEntity("series", entry.source, entry.key, entry.title)}>{inner}</button>
            : <span key={`${entry.source}:${entry.key || entry.title}`} className="detail-series">{inner}</span>;
        })}
        <h1 title={work.title}>{splitSeriesTitle(work.title, series[0]?.title).rest}</h1>
        <div className="detail-people">{authors.map((person) => {
          const inner = <><AuthorAvatar work={{ ...work, authorId: person.key, source: person.source }} offline={!online} offlineAuthorCover={Boolean(snapshot?.hasAuthorCover)} snapshotGeneration={snapshot?.savedAtMs} /><span>{person.displayName}</span></>;
          return browsable && person.key
            ? <button key={`${person.source}:${person.key}`} type="button" className="detail-person" onClick={() => navigation.openEntity("person", person.source, person.key, person.displayName)}>{inner}</button>
            : <span key={`${person.source}:${person.key}`} className="detail-person">{inner}</span>;
        })}</div>
        <WorkFacts items={workFacts(work, snapshot?.pageCount)} />
      </div>
    <div className="reader-front__actions">
      {resuming
        ? <button type="button" className="primary-button detail-read" onClick={onRead}><Icons.read aria-hidden="true" />続きを読む</button>
        : <button type="button" className="reader-front__down" onClick={onRead}><Icons.down aria-hidden="true" />本文へ</button>}
      <WorkFavoriteButton work={work} className="card-action" readOnly={!online} />
      <WorkWatchButton work={work} className="card-action" readOnly={!online} />
      {online && (saved && !outdated && !saving
        ? <span className="card-action" data-tone="ok" role="img" aria-label="端末に保存済み" title="端末に保存済み"><Icons.confirm aria-hidden="true" /></span>
        : <button type="button" className="card-action" data-tone={outdated ? "warn" : undefined} data-busy={saving || undefined} disabled={saving} aria-label={saveLabel} title={saveLabel} onClick={() => void save()}><SaveIcon aria-hidden="true" /></button>)}
      <button type="button" className="card-action" aria-label="その他の操作" aria-haspopup="dialog" title="その他" onClick={() => setMenu(true)}><Icons.more aria-hidden="true" /></button>
    </div>
    </div>
    {problem && <p className="inline-alert" role="alert">{problem}</p>}

    {info?.hold && !(info.hold === "incomplete" && info.missingImages > 0) && <WorkHold source={work.source} hold={info.hold} />}
    {info && info.missingImages > 0 && <MissingImages work={work} count={info.missingImages} />}
    <FrontDescription source={work.excerpt} />
    {tags.length > 0 && <div className="detail-tags" aria-label="タグ">{tags.map((tag, index) => browsable ? <button key={`${tag}:${index}`} type="button" onClick={() => navigation.openTag(tag)}>{tag}</button> : <span key={`${tag}:${index}`}>{tag}</span>)}</div>}
    <div className="reader-front__rows">
      {info?.notes.map((note) => <WorkNote key={note.kind} note={note} />)}
      <FrontMore work={work} metadata={info} snapshot={snapshot} editable={editable} />
    </div>

    {menu && <WorkMenu work={work} online={online && browsable} editable={editable} saved={saved && { changed: outdated }} onSaved={() => { if (snapshot) onRemoved(); else { void saves.refetch(); onSaved?.(); } }} onClose={() => setMenu(false)} />}
  </section>;
}

/** あらすじ。五行までを見せ、続きがあるときだけ開ける。空行の連なりは一つに詰める。 */
function FrontDescription({ source }: { source: string | null }) {
  const text = useMemo(() => plainText(source).replace(/[ \t\u3000]+$/gm, "").replace(/\n{3,}/g, "\n\n"), [source]);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const body = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const node = body.current;
    if (!node || open) return;
    const measure = () => setLong(node.scrollHeight > node.clientHeight + 2);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, open]);
  if (!text) return null;
  return <div className="detail-section" role="group" aria-label="概要">
    <p ref={body} className="detail-description" data-expanded={open || undefined}>{text}</p>
    {(long || open) && <button type="button" className="detail-more" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{open ? "たたむ" : "すべて表示"}</button>}
  </div>;
}

/** 毎回は見ない物。開いたときだけ引く。 */
function FrontMore({ work, metadata, snapshot, editable }: { work: PcWork; metadata: PcMetadata | null; snapshot?: OfflineWork; editable: boolean }) {
  const navigation = useAppNavigation();
  const [open, setOpen] = useState(false);
  const [collecting, setCollecting] = useState(false);
  const [viewing, setViewing] = useState(false);
  const online = !snapshot;
  const listed = useQuery({ queryKey: ["work-collections", work.id, connectedShelfKey()], queryFn: () => getPcWorkCollections(work.id), enabled: open && online }).data;
  const collections = snapshot ? snapshot.collections ?? [] : listed ?? [];
  const versions = metadata?.versions ?? [];
  const names = [(editable || collections.length > 0) && "コレクション", work.assetCount > 0 && "画像", versions.length > 1 && "変更の履歴"].filter(Boolean);
  if (!names.length) return null;
  return <details className="work-note reader-front__more" open={open} onToggle={(event) => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary><Icons.next aria-hidden="true" /><span>{names.join("・")}</span></summary>
    {open && <div className="reader-front__extra">
      {(collections.length > 0 || editable) && <section className="detail-section"><div className="detail-section-head"><h2>コレクション</h2>{editable && <button type="button" className="quiet-button" onClick={() => setCollecting(true)}><Icons.add aria-hidden="true" />追加・変更</button>}</div>{collections.length > 0 && <div className="detail-collections">{collections.map((collection) => navigation.canBrowseServer && online ? <button key={collection.id} type="button" onClick={() => navigation.push({ page: { ...homePage, criteria: defaultPcSearch, tab: "collections", collectionId: collection.id }, reader: null })}>{collection.name}<Icons.next aria-hidden="true" /></button> : <span key={collection.id}>{collection.name}</span>)}</div>}</section>}
      {work.assetCount > 0 && <button type="button" className="quiet-button detail-images" onClick={() => setViewing(true)}><Icons.assets aria-hidden="true" />画像を見る</button>}
      {versions.length > 0 && <WorkRevisions work={work} versions={versions} />}
    </div>}
    {collecting && <CollectSheet works={[work]} onClose={() => setCollecting(false)} />}
    {viewing && <WorkImages work={work} offline={!online} onClose={() => setViewing(false)} />}
  </details>;
}
