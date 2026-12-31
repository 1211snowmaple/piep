import { CONTENT_TYPE_LABELS } from "@shared/format";
import { Icons } from "./icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AuthorAvatar } from "./WorkCard";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { WorkThumbnail } from "./WorkThumbnail";
import { WorkFavoriteButton } from "./FavoriteButton";
import { WorkWatchButton } from "./WatchButton";
import { CollectSheet } from "./CollectSheet";
import { EpubSheet } from "./EpubSheet";
import { WorkImages } from "./WorkImages";
import { WorkRevisions } from "./WorkRevisions";
import { MissingImages, WorkHold, WorkNote } from "./WorkNotes";
import { WorkFacts, workFacts } from "./WorkFacts";
import { forgetReading } from "./recentReading";
import { defaultPcSearch, deleteOfflineWork, getPcMetadata, getPcWorkCollections, listOfflineWorks, pcErrorMessage, sameSavedVersion, sameWork, saveOfflineWork, type OfflineWork, type PcCollection, type PcWork } from "./pcApi";
import { connectedShelfKey } from "./shelf";
import { homePage, useAppNavigation } from "./appHistory";
import { hasLocalPosition, isShelvedReading } from "./localReading";
import { showNotice } from "./editNotice";
import { neighborWorks, useReadingOrder } from "./readingOrder";
import { plainText } from "./workText";

export type SelectedWork = { work: PcWork; offline: false } | { work: PcWork; offline: true; snapshot: OfflineWork };


/**
 * 作品の詳細。ここへ来るのは「読む前に確かめたい」か「作者やシリーズへ移りたい」とき。
 * デスクトップ版の作品ページと同じく、左に表紙、右に印・シリーズ・題名・作者を置く。
 * 事実は升目にせず一行に流す。操作は画面の下に固定し、読むを横いっぱいに置いて、保存とお気に入りを右に添える。
 * 携帯は戻る操作で閉じるので戻るボタンを置かない。タブレットの窓には閉じる印を右上に置く。
 */
export function WorkDetail({ selected, onBack, onRead, onSaved, onRemoved, savedRevision }: {
  selected: SelectedWork;
  onBack: () => void;
  onRead: () => void;
  onSaved: () => void;
  onRemoved: () => void;
  savedRevision: number;
}) {
  const navigation = useAppNavigation();
  const browsable = navigation.canBrowseServer;
  const online = !selected.offline;
  const metadataQuery = useQuery({ queryKey: ["metadata", selected.work.id], queryFn: () => getPcMetadata(selected.work.id), enabled: online });
  const collectionsQuery = useQuery({ queryKey: ["work-collections", selected.work.id, connectedShelfKey()], queryFn: () => getPcWorkCollections(selected.work.id), enabled: online });
  const savedQuery = useQuery({ queryKey: ["offline-works", savedRevision], queryFn: listOfflineWorks, enabled: online, staleTime: Infinity });
  const metadata = metadataQuery.data && sameWork(metadataQuery.data.work, selected.work) ? metadataQuery.data : undefined;
  const work = metadata?.work ?? selected.work;
  const collections: PcCollection[] = selected.offline ? selected.snapshot.collections ?? [] : collectionsQuery.data ?? [];
  const orders = useReadingOrder(selected.work, online && browsable);
  const neighbors = [...neighborWorks(orders, "next"), ...neighborWorks(orders, "previous")];
  const [justSaved, setJustSaved] = useState<OfflineWork | null>(null);
  const saved = selected.offline ? selected.snapshot : justSaved ?? savedQuery.data?.find((item) => sameWork(item.work, selected.work)) ?? null;
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [collecting, setCollecting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [viewingImages, setViewingImages] = useState(false);
  const collectable = online && navigation.canWriteFavorites;
  const [expanded, setExpanded] = useState(false);
  const [clamped, setClamped] = useState(false);
  const descriptionRef = useRef<HTMLParagraphElement>(null);

  const people = selected.offline ? selected.snapshot.people : metadata?.people;
  const seriesList = selected.offline ? selected.snapshot.series : metadata?.series;
  const authors = people?.length ? people : work.authorId ? [{ source: work.source, key: work.authorId, role: "", displayName: work.authorName }] : [];
  const series = seriesList?.length ? seriesList : work.seriesTitle ? [{ source: work.source, key: work.seriesId ?? "", title: work.seriesTitle, contentOrder: null }] : [];
  const description = useMemo(() => plainText(work.excerpt), [work.excerpt]);
  const tags = work.tags ?? [];
  const resume = hasLocalPosition(work);
  // 版と編集の UUID で比べる。
  const outdated = Boolean(online && saved && !sameSavedVersion(work, saved));

  useEffect(() => {
    const node = descriptionRef.current;
    if (node && !expanded) setClamped(node.scrollHeight > node.clientHeight + 2);
  }, [description, expanded]);

  const save = async () => {
    setSaving(true);
    setProblem(null);
    try {
      setJustSaved(await saveOfflineWork(work.id));
      onSaved();
    } catch (error) { setProblem(pcErrorMessage(error)); }
    finally { setSaving(false); }
  };

  const remove = async () => {
    setMenuOpen(false);
    if (!saved || !window.confirm(`「${work.title}」の端末内の保存を削除しますか？`)) return;
    setRemoving(true);
    setProblem(null);
    try {
      await deleteOfflineWork(saved.work);
      setJustSaved(null);
      onRemoved();
    } catch (error) { setProblem(pcErrorMessage(error)); }
    finally { setRemoving(false); }
  };

  const readLabel = resume ? "続きから読む" : selected.offline ? "端末の保存で読む" : "読む";

  const menu = (saved || online || isShelvedReading(work)) && <div className="detail-menu-root"><button className="detail-icon" type="button" aria-label="その他の操作" aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)}><Icons.more aria-hidden="true" /></button>{menuOpen && <div className="detail-menu">{online && <button type="button" onClick={() => { setMenuOpen(false); setExporting(true); }}><Icons.epub aria-hidden="true" />EPUBを書き出す</button>}{isShelvedReading(work) && <button type="button" onClick={() => { setMenuOpen(false); void forgetReading([work]).then(() => showNotice("読みかけから外しました", false)); }}><Icons.hide aria-hidden="true" />読みかけから外す</button>}{saved && <button type="button" data-tone="danger" disabled={removing} onClick={() => void remove()}><Icons.delete aria-hidden="true" />{removing ? "削除中…" : "端末から削除"}</button>}</div>}</div>;

  return <div className="detail" role="dialog" aria-modal="true" aria-label={`${work.title}の詳細`}>
    <main className="detail-scroll">
      <div className="detail-layout">
        <div className="detail-hero">
          <div className="detail-cover"><WorkThumbnail work={work} offline={selected.offline} snapshotGeneration={selected.offline ? selected.snapshot.savedAtMs : undefined} variant="detail" /></div>
          <div className="detail-heading">
            <div className="detail-top">
              <div className="detail-labels"><ProviderMark provider={work.source} /><span>{CONTENT_TYPE_LABELS[work.contentType] ?? "作品"}</span>{metadata?.work.edited && <span><Icons.edit aria-hidden="true" />編集版</span>}{selected.offline && <span>端末に保存</span>}</div>
              <div className="detail-utility">{menu}<button className="detail-icon detail-close" type="button" onClick={onBack} aria-label="閉じる"><Icons.cancel aria-hidden="true" /></button></div>
            </div>
            {series.map((entry) => {
              const inner = <><span>{entry.title}</span>{entry.contentOrder != null && <small>第{entry.contentOrder}話</small>}</>;
              return browsable && entry.key
                ? <button key={`${entry.source}:${entry.key}`} type="button" className="detail-series" onClick={() => navigation.openEntity("series", entry.source, entry.key, entry.title)}>{inner}</button>
                : <span key={`${entry.source}:${entry.key || entry.title}`} className="detail-series">{inner}</span>;
            })}
            <h1>{work.title}</h1>
            <div className="detail-people">
              {authors.map((person) => {
                const inner = <><AuthorAvatar work={{ ...work, authorId: person.key, source: person.source }} offline={selected.offline} offlineAuthorCover={selected.offline ? Boolean(selected.snapshot.hasAuthorCover) : false} snapshotGeneration={selected.offline ? selected.snapshot.savedAtMs : undefined} /><span>{person.displayName}</span></>;
                return browsable && person.key
                  ? <button key={`${person.source}:${person.key}`} type="button" className="detail-person" onClick={() => navigation.openEntity("person", person.source, person.key, person.displayName)}>{inner}</button>
                  : <span key={`${person.source}:${person.key}`} className="detail-person">{inner}</span>;
              })}
            </div>
            <WorkFacts items={workFacts(work, selected.offline ? selected.snapshot.pageCount : undefined)} />
          </div>
        </div>
        <div className="detail-content">
          {metadata?.hold && !(metadata.hold === "incomplete" && metadata.missingImages > 0) && <WorkHold source={work.source} hold={metadata.hold} />}
          {metadata && metadata.missingImages > 0 && <MissingImages work={work} count={metadata.missingImages} />}
          {tags.length > 0 && <div className="detail-tags" aria-label="タグ">{tags.map((tag, index) => browsable ? <button key={`${tag}:${index}`} type="button" onClick={() => navigation.openTag(tag)}>{tag}</button> : <span key={`${tag}:${index}`}>{tag}</span>)}</div>}
          {description && <section className="detail-section" aria-label="概要"><p ref={descriptionRef} className="detail-description" data-expanded={expanded || undefined}>{description}</p>{(clamped || expanded) && <button type="button" className="detail-more" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>{expanded ? "たたむ" : "すべて表示"}</button>}</section>}
          {metadata?.notes.map((note) => <WorkNote key={note.kind} note={note} />)}
          {work.assetCount > 0 && <button type="button" className="quiet-button detail-images" onClick={() => setViewingImages(true)}><Icons.assets aria-hidden="true" />画像を見る</button>}
          {(collections.length > 0 || collectable) && <section className="detail-section"><div className="detail-section-head"><h2>コレクション</h2>{collectable && <button type="button" className="quiet-button" onClick={() => setCollecting(true)}><Icons.add aria-hidden="true" />追加・変更</button>}</div>{collections.length > 0 && <div className="detail-collections">{collections.map((collection) => browsable ? <button key={collection.id} type="button" onClick={() => navigation.push({ page: { ...homePage, criteria: defaultPcSearch, tab: "collections", collectionId: collection.id }, detail: null, reader: null })}>{collection.name}<Icons.next aria-hidden="true" /></button> : <span key={collection.id}>{collection.name}</span>)}</div>}</section>}
          {neighbors.length > 0 && <section className="detail-section"><h2>前後の話</h2><div className="detail-neighbors">{neighbors.map(({ work: near, label, place }) => <button key={`${label}:${near.id}`} type="button" onClick={() => navigation.push({ detail: { work: near, offline: false }, reader: null })}><small>{label} · {place}</small><span>{near.title}</span></button>)}</div></section>}
          {metadata && <WorkRevisions work={work} versions={metadata.versions} />}
          {problem && <p className="inline-alert" role="alert">{problem}</p>}
        </div>
      </div>
    </main>
    {/* 読むを横いっぱいに置き、保存とお気に入りはその右に添える。保存より新しい版があるときだけ一言足す。 */}
    <footer className="detail-actions">
      {online && outdated && !saving && <p className="detail-actions-note">端末の保存より新しい版があります</p>}
      <div className="detail-actions-row">
        <button className="primary-button detail-read" type="button" onClick={onRead}><Icons.read aria-hidden="true" />{readLabel}</button>
        {online && (saved && !outdated && !saving
          ? <span className="dock-action" data-tone="ok" role="img" aria-label="端末に保存済み" title="端末に保存済み"><Icons.confirm aria-hidden="true" /><small aria-hidden="true">保存済み</small></span>
          : <button className="dock-action" type="button" data-tone={outdated ? "warn" : undefined} data-busy={saving || undefined} disabled={saving} aria-label={saving ? "保存しています" : outdated ? "端末の保存を更新" : "端末に保存"} title={outdated ? "端末の保存を更新" : "端末に保存"} onClick={() => void save()}>{saving ? <Icons.busy aria-hidden="true" /> : outdated ? <Icons.updates aria-hidden="true" /> : <Icons.saveOffline aria-hidden="true" />}<small aria-hidden="true">{saving ? "保存中" : outdated ? "更新" : "端末に保存"}</small></button>)}
        <WorkFavoriteButton work={work} className="dock-action" readOnly={selected.offline} named />
        <WorkWatchButton work={work} className="dock-action" readOnly={selected.offline} named />
      </div>
    </footer>
    {exporting && <EpubSheet target={{ kind: "work", targetId: work.id, title: work.title }} onClose={() => setExporting(false)} />}
    {viewingImages && <WorkImages work={work} offline={selected.offline} onClose={() => setViewingImages(false)} />}
    {collecting && <CollectSheet works={[work]} onClose={() => setCollecting(false)} />}
  </div>;
}
