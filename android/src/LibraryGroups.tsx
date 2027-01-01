import { LoadProblem } from "./LoadProblem";
import { foldText } from "@shared/searchText";
import type { ReaderOpening } from "./OnlineReader";
import { Icons } from "./icons";
import { useEffect, useMemo, useState } from "react";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getPcCollection, listPcCollections, listPcEntities, type PcCollection, type PcEntity, type PcWork } from "./pcApi";
import { connectedShelfKey } from "./shelf";
import { EntityCardFrame, type EntityCardParts } from "@shared/ui/EntityCardFrame";
import type { MobileEntityFilter } from "@shared/mobileApi";
import { formatNumber, formatDateNumeric } from "@shared/format";
import { isCardControl, WorkCard } from "./WorkCard";
import { TargetWatchButton } from "./WatchButton";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { EpubSheet } from "./EpubSheet";
import { CollectionArtwork } from "./CollectionArtwork";
import { GroupContinue } from "./GroupContinue";
import { VirtualWorkList } from "./VirtualWorkList";
import { entityCoverUrl, hasProfileImages, imageRecentlyFailed, NoProfileImage, SmoothImage } from "./images";
import { splitEntitySort, type EntitySort } from "./librarySort";
import { refreshShortList, useAutoLoad, useSavedIds, useSavedStates, useStatusRecovery } from "./workList";
import { deleteSavedWorks, SelectButton, selectionOf, SelectionBar, useWorkSelection } from "./workSelection";

export function GroupArtwork({ kind, src, initial, source }: { kind: "people" | "series" | "collections"; src: string | null; initial?: string; source?: string }) {
  const [failed, setFailed] = useState(() => imageRecentlyFailed(src));
  useEffect(() => { setFailed(imageRecentlyFailed(src)); }, [src]);
  const noImage = kind === "people" && source !== undefined && hasProfileImages(source) && (!src || failed);
  return <span className={`group-card-art group-card-art--${kind}`} aria-hidden="true">
    {noImage ? <NoProfileImage /> : kind === "people" ? <Icons.person /> : kind === "series" ? <Icons.series /> : initial}
    {src && !failed && <SmoothImage src={src} alt="" onFailed={() => setFailed(true)} />}
  </span>;
}

const savedDate = (at: number) => formatDateNumeric(at);

/** 作者・シリーズ・コレクションの一枚。骨組みはデスクトップ版と同じで、どこを押しても開く。 */
export function GroupCard({ name, onOpen, row, ...parts }: Omit<EntityCardParts, "name"> & { name: string; onOpen: () => void }) {
  return <article className="entity-card" data-view={row ? "compact" : undefined} onClick={(event) => { if (!isCardControl(event.target)) onOpen(); }}>
    <EntityCardFrame row={row} name={<button type="button" className="entity-card__open" onClick={onOpen}>{name}</button>} {...parts} />
  </article>;
}

export function EntityCard({ kind, entity, onOpen }: { kind: "people" | "series"; entity: PcEntity & { readSequence?: number }; onOpen: () => void }) {
  const series = kind === "series";
  return <GroupCard row name={entity.displayName} onOpen={onOpen}
    face={<GroupArtwork kind={kind} source={entity.source} src={entity.hasCover ? entityCoverUrl(kind, entity.source, entity.sourceKey) : null} />}
    provider={<ProviderMark provider={entity.source} compact />}
    // 札は名前の幅を削らないよう、作者の行に続ける。
    author={(entity.authorName || entity.unsavedCount > 0 || entity.isConcluded !== null) && <span className="entity-card__byline">
      {entity.authorName && <span className="entity-card__author">{entity.authorName}</span>}
      {entity.unsavedCount > 0 && <span className="work-card__mark" data-tone="warn">未保存 {formatNumber(entity.unsavedCount)}</span>}
      {entity.isConcluded !== null && <span className="work-card__mark" data-tone={entity.isConcluded ? undefined : "reading"}>{entity.isConcluded ? "完結" : "連載中"}</span>}
    </span>}
    facts={<><b>{formatNumber(entity.count)}{series ? "話" : "作品"}</b>{entity.textLength > 0 && <span>{formatNumber(entity.textLength)}字</span>}{entity.latestSavedAt > 0 && <span>最終保存 {savedDate(entity.latestSavedAt)}</span>}</>}
    action={<TargetWatchButton mark name={entity.displayName} target={{ kind: series ? "series" : "author", source: entity.source, key: entity.sourceKey }} watching={entity.watching} readSequence={entity.readSequence} />}
  />;
}

const filters: Record<"people" | "series", [MobileEntityFilter, string][]> = {
  people: [["watching", "監視中"], ["pixiv", "pixiv"], ["fanbox", "FANBOX"]],
  series: [["watching", "監視中"], ["ongoing", "連載中"], ["concluded", "完結"]],
};

export function GroupSkeleton() {
  return <div className="group-grid" role="status" aria-label="読み込んでいます">{Array.from({ length: 6 }, (_, index) => <div className="group-card group-card--skeleton" key={index} aria-hidden="true"><span className="skeleton-block group-card-art" /><span className="group-card-text"><span className="skeleton-block skeleton-line skeleton-line--title" /><span className="skeleton-block skeleton-line skeleton-line--short" /></span></div>)}</div>;
}

/** 作者やシリーズを開いて戻った時に、同じ絞り込みで並べ直す。 */
const lastFilter: Record<"people" | "series", MobileEntityFilter | null> = { people: null, series: null };

export function EntityBrowser({ kind, query, sort, onOpen }: {
  kind: "people" | "series";
  query: string;
  sort: EntitySort;
  onOpen: (entity: PcEntity) => void;
}) {
  const noun = kind === "people" ? "作者・クリエイター" : "シリーズ";
  const [filter, setFilter] = useState<MobileEntityFilter | null>(() => lastFilter[kind]);
  const choose = (next: MobileEntityFilter | null) => { lastFilter[kind] = next; setFilter(next); };
  const list = useInfiniteQuery({
    queryKey: ["entities", kind, query, sort, filter, connectedShelfKey()],
    queryFn: ({ pageParam }) => listPcEntities(kind, query, pageParam, splitEntitySort(sort), filter),
    initialPageParam: 0,
    getNextPageParam: (last) => last.nextOffset ?? undefined,
    placeholderData: keepPreviousData,
    refetchOnMount: refreshShortList,
  });
  useStatusRecovery(list.error);
  const items = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);
  const total = list.data?.pages[0]?.total ?? 0;
  const loadMore = useAutoLoad(list.hasNextPage && !list.isFetchingNextPage && !list.isPlaceholderData && !list.error, items.length, () => { void list.fetchNextPage(); });

  return <section className="group-browser" data-stale={list.isPlaceholderData || undefined}>
    <div className="quick-filters" role="group" aria-label={`${noun}を絞り込む`}>{([[null, "すべて"], ...filters[kind]] as [MobileEntityFilter | null, string][]).map(([value, label]) => <button key={label} type="button" aria-pressed={filter === value} onClick={() => choose(value)}>{label}</button>)}</div>
    <div className="results-bar">{list.data && <span>{formatNumber(total)}件</span>}</div>
    {list.error ? <LoadProblem error={list.error} busy={list.isFetching} onRetry={() => void (list.isFetchNextPageError ? list.fetchNextPage() : list.refetch())} /> : null}
    {list.isPending ? <GroupSkeleton /> : items.length ? <VirtualWorkList listKey={`entities:${kind}:${query}:${sort}:${filter ?? ""}`} minColumn={300} estimatedHeight={72} items={items} itemKey={(entity) => `${entity.source}:${entity.sourceKey}`} renderItem={(entity) => <EntityCard kind={kind} entity={entity} onOpen={() => onOpen(entity)} />} />
      : !list.error && <section className="empty-card"><h2>{noun}が見つかりません</h2><p>{query ? "検索語を変えて試してください。" : filter ? "条件に合うものがありません。" : `作品を保存すると、${noun}がここに並びます。`}</p></section>}
    {list.hasNextPage && <div className="load-more" ref={loadMore}>{list.isFetchingNextPage ? <span className="load-more-status" role="status">続きを読み込んでいます…</span> : <button className="secondary-button" type="button" onClick={() => void list.fetchNextPage()}>さらに表示</button>}</div>}
  </section>;
}

export function CollectionCard({ collection, onOpen }: { collection: PcCollection; onOpen: () => void }) {
  const missing = collection.memberCount - collection.availableCount;
  return <GroupCard name={collection.name} onOpen={onOpen}
    face={<CollectionArtwork collection={collection} />}
    description={collection.description && <span className="entity-card__description">{collection.description}</span>}
    facts={<><b>{formatNumber(collection.memberCount)}作品</b>{collection.textLength > 0 && <span>{formatNumber(collection.textLength)}字</span>}{collection.updatedAt > 0 && <span>変更 {savedDate(collection.updatedAt)}</span>}</>}
    action={(missing > 0 || collection.collectionKind === "ordered") && <>
      {missing > 0 && <span className="work-card__mark" data-tone="warn">未保存 {formatNumber(missing)}</span>}
      {collection.collectionKind === "ordered" && <span className="work-card__mark">順序付き</span>}
    </>}
  />;
}

export function CollectionBrowser({ query, onOpen }: { query: string; onOpen: (collection: PcCollection) => void }) {
  const list = useQuery({ queryKey: ["collections", connectedShelfKey()], queryFn: listPcCollections });
  useStatusRecovery(list.error);
  const items = list.data ?? [];
  const needle = foldText(query);
  const visible = items.filter((item) => foldText(`${item.name} ${item.description ?? ""}`).includes(needle));
  return <section className="group-browser">
    <div className="results-bar">{list.data && <span>{formatNumber(items.length)}件</span>}</div>
    {list.error ? <LoadProblem error={list.error} busy={list.isFetching} onRetry={() => void list.refetch()} /> : null}
    {list.isPending ? <GroupSkeleton /> : visible.length ? <div className="group-grid">{visible.map((item) => <CollectionCard key={item.id} collection={item} onOpen={() => onOpen(item)} />)}</div>
      : !list.error && <section className="empty-card"><h2>{query ? "該当するコレクションがありません" : "コレクションがありません"}</h2><p>{query ? "検索語を変えて試してください。" : "デスクトップ版で作成したコレクションがここに表示されます。"}</p></section>}
  </section>;
}

export function CollectionMembers({ collectionId, query, savedRevision, onOpenWork, onOpenDetail, onSaved }: { collectionId: string; query: string; savedRevision: number; onOpenWork: (work: PcWork, opening?: ReaderOpening) => void; onOpenDetail: (work: PcWork) => void; onSaved: () => void }) {
  const detail = useQuery({ queryKey: ["collection", collectionId, connectedShelfKey()], queryFn: () => getPcCollection(collectionId) });
  useStatusRecovery(detail.error);
  const selected = detail.data;
  const needle = foldText(query);
  const members = selected?.members.filter((member) => !needle || foldText(`${member.title} ${member.authorName} ${member.work?.seriesTitle ?? ""} ${member.work?.tags.join(" ") ?? ""}`).includes(needle)) ?? [];
  const savedState = useSavedStates(savedRevision);
  const [exporting, setExporting] = useState(false);
  const selection = useWorkSelection();
  const savedIds = useSavedIds(savedRevision);
  const works = members.flatMap((member) => member.work ? [member.work] : []);
  return <section className="group-browser">
    {detail.error ? <LoadProblem error={detail.error} busy={detail.isFetching} onRetry={() => void detail.refetch()} /> : null}
    {detail.isPending ? <GroupSkeleton /> : selected && <>
      <div className="section-heading group-heading"><h2>{selected.name}</h2><span>{formatNumber(selected.memberCount)}作品</span>{selected.availableCount > 0 && <button type="button" className="quiet-button group-export" onClick={() => setExporting(true)}><Icons.epub aria-hidden="true" />EPUBを書き出す</button>}</div>
      {exporting && <EpubSheet target={{ kind: "collection", targetId: selected.id, title: selected.name }} onClose={() => setExporting(false)} />}
      {selected.description && <p className="group-description">{selected.description}</p>}
      {selected.reading && <GroupContinue reading={selected.reading} unit="作品" onRead={onOpenWork} />}
      {works.length > 0 && <div className="results-bar"><span>{selected.collectionKind === "ordered" ? "読む順" : ""}</span><SelectButton selection={selection} /></div>}
      <SelectionBar selection={selection} items={works} onSaved={onSaved} savedIds={savedIds} onDeleteSaved={(chosen) => deleteSavedWorks(chosen).then(onSaved)} />
      {members.length ? <VirtualWorkList listKey={`collection:${collectionId}:${needle}`} items={members} itemKey={(member) => `${member.position}:${member.work?.id ?? member.title}`} renderItem={(member) => member.work ? <WorkCard work={member.work} select={selectionOf(selection, member.work)} onRead={(opening) => onOpenWork(member.work!, opening)} onDetail={() => onOpenDetail(member.work!)} savedState={savedState(member.work)} onSaved={onSaved} prefix={selected.collectionKind === "ordered" ? `${member.position + 1}番目` : undefined} /> : <div className="group-missing"><strong>{member.title}</strong><span>{member.authorName}・サーバーに作品データがありません</span></div>} />
        : <section className="empty-card"><h2>作品が見つかりません</h2><p>このコレクション内の検索語を変えてください。</p></section>}
    </>}
  </section>;
}
