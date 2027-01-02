import { useClamped } from "./useClamped";
import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CONTENT_TYPE_LABELS } from "@shared/format";
import { ProviderMark } from "@shared/ui/ProviderMark";
import type { MobileWorkNote } from "@shared/mobileApi";
import { homePage, useAppNavigation } from "./appHistory";
import { CollectSheet } from "./CollectSheet";
import { WorkFavoriteButton } from "./FavoriteButton";
import { Icons } from "./icons";
import { defaultPcSearch, getPcMetadata, getPcWorkCollections, listOfflineWorks, sameSavedVersion, sameWork, type OfflineWork, type PcMetadata, type PcWork } from "./pcApi";
import { Sheet } from "./Sheet";
import { connectedShelfKey } from "./shelf";
import { AuthorAvatar } from "./WorkCard";
import { WorkFacts, workFacts } from "./WorkFacts";
import { WorkImages } from "./WorkImages";
import { WorkMenu } from "./WorkMenu";
import { WorkWatchButton } from "./WatchButton";
import { MissingImages, NoteSource, WorkHold, WorkNote } from "./WorkNotes";
import { WorkRevisions } from "./WorkRevisions";
import { WorkThumbnail } from "./WorkThumbnail";
import { useSaveToDevice } from "./saveToDevice";
import { splitSeriesTitle } from "@shared/workTitle";
import { plainText } from "./workText";

/**
 * 作品の扉。本文の前に置き、下へ送るとそのまま読み始められる。一覧の上に重ねる「作品の詳細」も同じ物。
 *
 * 詳細と本文を別の画面に分けない。表紙・題・作者・あらすじを読んで気に入ったら、指を止めずに
 * 続きを読める。読むと決めて開いたとき（カードの「読む」と次の話）は、ここを通らず本文から始まる。
 * 画像と版は書いてある数から、コレクションは操作の印から開き、本文を遠ざけない。
 */
export function WorkFront({ work, metadata, snapshot, onSaved, onRemoved }: {
  work: PcWork;
  /** 棚の作品の詳しい情報。届くまでは一覧で知っている分だけを出す。 */
  metadata: PcMetadata | null;
  /** 端末に保存した作品として開いたとき。 */
  snapshot?: OfflineWork;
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
  const { saving, problem, save } = useSaveToDevice(work, () => { void saves.refetch(); onSaved?.(); });
  const [menu, setMenu] = useState(false);
  const [open, setOpen] = useState<"images" | "revisions" | null>(null);

  const people = snapshot ? snapshot.people : info?.people;
  const seriesList = snapshot ? snapshot.series : info?.series;
  const authors = people?.length ? people : work.authorId || work.authorName ? [{ source: work.source, key: work.authorId, role: "", displayName: work.authorName }] : [];
  const series = seriesList?.length ? seriesList : work.seriesTitle ? [{ source: work.source, key: work.seriesId ?? "", title: work.seriesTitle, contentOrder: null }] : [];
  const tags = work.tags ?? [];
  const versions = info?.versions ?? [];
  // 枚数と版は、書いてある所から直接開く。同じ物の入口を下にもう一つ作らない。
  const opens: Record<string, (() => void) | undefined> = { assets: () => setOpen("images"), version: versions.length > 1 ? () => setOpen("revisions") : undefined };
  const facts = workFacts(work, snapshot?.pageCount).map((fact) => ({ ...fact, onOpen: opens[fact.key] }));
  const note = (kind: string) => info?.notes.find((entry) => entry.kind === kind);
  const synopsis = note("synopsis");
  const recap = note("recap");
  const saveLabel = saving ? "端末に保存しています" : outdated ? "端末の保存を更新" : "端末に保存";
  const SaveIcon = saving ? Icons.busy : outdated ? Icons.updates : Icons.saveOffline;

  return <section className="reader-front" aria-label="作品の詳細">
    <div className="reader-front__main">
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
        <WorkFacts items={facts} />
      </div>
    <div className="reader-front__actions">
      <WorkFavoriteButton work={work} className="card-action" readOnly={!online} />
      {online && (saved && !outdated && !saving
        ? <span className="card-action" data-tone="ok" role="img" aria-label="端末に保存済み" title="端末に保存済み"><Icons.confirm aria-hidden="true" /></span>
        : <button type="button" className="card-action" data-tone={outdated ? "warn" : undefined} data-busy={saving || undefined} disabled={saving} aria-label={saveLabel} title={saveLabel} onClick={() => void save()}><SaveIcon aria-hidden="true" /></button>)}
      {online && <WorkWatchButton work={work} />}
      <CollectionButton work={work} snapshot={snapshot} editable={editable} />
      <button type="button" className="card-action" aria-label="その他の操作" aria-haspopup="dialog" title="その他" onClick={() => setMenu(true)}><Icons.more aria-hidden="true" /></button>
    </div>
    </div>
    {problem && <p className="inline-alert" role="alert">{problem}</p>}

    {info?.hold && !(info.hold === "incomplete" && info.missingImages > 0) && <WorkHold source={work.source} hold={info.hold} />}
    {info && info.missingImages > 0 && <MissingImages work={work} count={info.missingImages} />}
    </div>
    <div className="reader-front__about">
      <FrontAbout excerpt={work.excerpt} synopsis={synopsis} />
      {tags.length > 0 && <div className="detail-tags" aria-label="タグ">{tags.map((tag, index) => browsable ? <button key={`${tag}:${index}`} type="button" onClick={() => navigation.openTag(tag)}>{tag}</button> : <span key={`${tag}:${index}`}>{tag}</span>)}</div>}
      {recap && <WorkNote note={recap} />}
    </div>

    {open === "images" && <WorkImages work={work} offline={!online} onClose={() => setOpen(null)} />}
    {open === "revisions" && <WorkRevisions work={work} versions={versions} onClose={() => setOpen(null)} />}
    {menu && <WorkMenu work={work} online={online && browsable} editable={editable} saved={saved && { changed: outdated }} onSaved={() => { if (snapshot) onRemoved(); else { void saves.refetch(); onSaved?.(); } }} onClose={() => setMenu(false)} />}
  </section>;
}

/**
 * どんな作品か。作者の書いた概要と、デスクトップ版で作ったあらすじは同じ役なので、同じ場所で切り替える。
 * あらすじは結末に触れることがあるので、選ぶまで見せない。
 */
function FrontAbout({ excerpt, synopsis }: { excerpt: string | null; synopsis?: MobileWorkNote }) {
  const text = useMemo(() => plainText(excerpt).replace(/[ \t\u3000]+$/gm, "").replace(/\n{3,}/g, "\n\n"), [excerpt]);
  const [view, setView] = useState<"excerpt" | "synopsis">("excerpt");
  if (!text) return synopsis ? <WorkNote note={synopsis} /> : null;
  if (!synopsis) return <div role="group" aria-label="概要"><FrontText text={text} /></div>;
  return <div>
    <div className="front-tabs" role="tablist" aria-label="作品の説明">
      <button type="button" role="tab" aria-selected={view === "excerpt"} onClick={() => setView("excerpt")}>概要</button>
      <button type="button" role="tab" aria-selected={view === "synopsis"} onClick={() => setView("synopsis")}>あらすじ</button>
    </div>
    <div role="tabpanel" aria-label={view === "excerpt" ? "概要" : "あらすじ"}>
      {view === "excerpt" ? <FrontText text={text} /> : <><p className="detail-description" data-expanded>{synopsis.text}</p><NoteSource note={synopsis} /></>}
    </div>
  </div>;
}

/** 五行までを見せ、続きがあるときだけ開ける。 */
function FrontText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const body = useRef<HTMLParagraphElement>(null);
  const long = useClamped(body, text, open);
  return <>
    <p ref={body} className="detail-description" data-expanded={open || undefined}>{text}</p>
    {(long || open) && <button type="button" className="detail-more" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{open ? "たたむ" : "すべて表示"}</button>}
  </>;
}

/** 入っているコレクション。入っていれば色を付け、押すとそこへ行ける。まだなら、そのまま入れる面を開く。 */
function CollectionButton({ work, snapshot, editable }: { work: PcWork; snapshot?: OfflineWork; editable: boolean }) {
  const navigation = useAppNavigation();
  const [open, setOpen] = useState<"list" | "collect" | null>(null);
  const close = () => setOpen(null);
  const online = !snapshot;
  const listed = useQuery({ queryKey: ["work-collections", work.id, connectedShelfKey()], queryFn: () => getPcWorkCollections(work.id), enabled: online && navigation.canBrowseServer }).data;
  const collections = snapshot ? snapshot.collections ?? [] : listed ?? [];
  if (!editable && !collections.length) return null;
  const label = collections.length ? `コレクション：${collections.map((entry) => entry.name).join("、")}` : "コレクションに追加";
  return <>
    <button type="button" className="card-action" data-tone="watch" data-on={collections.length > 0 || undefined} aria-haspopup="dialog" aria-label={label} title={label} onClick={() => setOpen(collections.length ? "list" : "collect")}><Icons.collection aria-hidden="true" /></button>
    {open === "list" && <Sheet title="コレクション" className="selection-more" onClose={close} footer={editable && <button type="button" className="quiet-button" onClick={() => setOpen("collect")}><Icons.add aria-hidden="true" />追加・変更</button>}>
      {collections.map((collection) => navigation.canBrowseServer && online
        ? <button key={collection.id} type="button" onClick={() => { close(); navigation.push({ page: { ...homePage, criteria: defaultPcSearch, tab: "collections", collectionId: collection.id }, reader: null }); }}><Icons.collection aria-hidden="true" />{collection.name}</button>
        : <p key={collection.id}>{collection.name}</p>)}
    </Sheet>}
    {open === "collect" && <CollectSheet works={[work]} onClose={close} />}
  </>;
}
