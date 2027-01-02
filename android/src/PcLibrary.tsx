import { ranksByRelevance, unsearchable } from "@shared/searchText";
import { EDIT_LABEL, REVISION_LABEL } from "@shared/filterLabels";
import type { ReaderOpening } from "./OnlineReader";
import { contentTypeLabel, formatNumber } from "@shared/format";
import { dateFieldLabel } from "@shared/dateFields";
import { useEffect, useMemo, useRef, useState } from "react";
import { Icons } from "./icons";
import { ContinueShelf } from "./ContinueShelf";
import { activeFilterCount, FilterSheet } from "./FilterSheet";
import { SearchField } from "./SearchField";
import { WorkCard } from "./WorkCard";
import { VirtualWorkList } from "./VirtualWorkList";
import { useReadingEntries, useReadingWorks } from "./readingWorks";
import { CollectionBrowser, CollectionMembers, EntityBrowser } from "./LibraryGroups";
import { ChoiceMenu, SortMenu, relevanceLabel } from "./SortMenu";
import { effectiveSort, entitySortGroups, entitySortLabel, loadEntitySort, saveEntitySort, sortLabels, type EntitySort, type FixedSort } from "./librarySort";
import { defaultPcSearch, lookupPcWork, pcConnectionIssue, type PcConnectionStatus, type PcSearchCriteria, type PcSort, type PcWork, joinSearchTerms } from "./pcApi";
import { useAppNavigation, type LibraryPage, type LibraryTab } from "./appHistory";
import { deleteSavedWorks, SelectButton, selectionOf, SelectionBar, useWorkSelection } from "./workSelection";
import { useSavedIds, useSavedStates, useWorkList, WorkListSkeleton, WorkResults } from "./workList";
import { scrollMainToTop } from "./workText";

const tabs: [LibraryTab, string][] = [
  ["works", "作品"],
  ["people", "作者"],
  ["series", "シリーズ"],
  ["collections", "コレクション"],
];

/** 端末とほかの端末の読書記録を合わせた一覧。 */
function ReadingShelf({ finished = false, reachable, savedRevision, onOpenWork, onOpenDetail, onSaved }: { finished?: boolean; reachable: boolean; savedRevision: number; onOpenWork: (work: PcWork, opening?: ReaderOpening) => void; onOpenDetail: (work: PcWork) => void; onSaved: () => void }) {
  const items = useReadingWorks(finished, reachable);
  const savedState = useSavedStates(savedRevision);
  const savedIds = useSavedIds(savedRevision);
  const selection = useWorkSelection();
  const works = useMemo(() => items.map((item) => item.work), [items]);
  return <>
    <div className="results-bar"><h2>{finished ? "読了" : "読みかけ"}</h2><span>{formatNumber(items.length)}作品</span>{items.length > 0 && <SelectButton selection={selection} />}</div>
    <SelectionBar selection={selection} items={works} onSaved={onSaved} savedIds={savedIds} onDeleteSaved={(chosen) => deleteSavedWorks(chosen).then(onSaved)} reading={finished ? "finished" : "reading"} />
    {items.length ? <VirtualWorkList listKey={finished ? "finished-shelf" : "reading-shelf"} items={items} itemKey={(item) => item.work.id} renderItem={(item) => <WorkCard work={item.work} select={selectionOf(selection, item.work)} reading={item.state} savedState={savedState(item.work)} onSaved={onSaved} onRead={(opening) => onOpenWork(item.work, opening)} onDetail={() => onOpenDetail(item.work)} />} />
      : <section className="empty-card"><h2>{finished ? "読了した作品はありません" : "読みかけの作品はありません"}</h2><p>{finished ? "読了した作品がここに並びます。" : "読み始めた作品がここに並びます。読み終えると「読了」へ移ります。"}</p></section>}
  </>;
}

export function PcLibrary({ page, status, statusLoading, onOpenWork, onOpenDetail, onGoToSettings, onSaved, onSaveCondition, savedRevision, pagingMode, showContinue, rememberedSort, onRememberedSortChange }: {
  page: LibraryPage;
  status: PcConnectionStatus | null;
  statusLoading: boolean;
  onOpenWork: (work: PcWork, opening?: ReaderOpening) => void;
  onOpenDetail: (work: PcWork) => void;
  onGoToSettings: () => void;
  onSaved: () => void;
  onSaveCondition: (name: string, criteria: PcSearchCriteria) => void;
  savedRevision: number;
  pagingMode: "auto" | "pages";
  /** 設定で「続きを読む」を消していれば false。 */
  showContinue: boolean;
  rememberedSort: FixedSort;
  onRememberedSortChange: (sort: FixedSort) => void;
}) {
  const navigation = useAppNavigation();
  // 端末の文字を大きくすると種類の列がはみ出す。選んでいる種類は、いつも見える所へ送る。
  const tabsRow = useRef<HTMLElement>(null);
  useEffect(() => { tabsRow.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" }); }, [page.tab]);
  const { tab, criteria, queries, collectionId, listPage, shelf } = page;
  const [filterOpen, setFilterOpen] = useState(false);
  const reachable = Boolean(status?.reachable);
  const continueItems = useReadingEntries(false, reachable);
  const inCollection = tab === "collections" && collectionId !== null;
  const appliedQuery = tab === "works" ? criteria.text : tab === "collections" && collectionId ? queries.members : queries[tab];
  const [input, setInput] = useState(appliedQuery);
  useEffect(() => { setInput(appliedQuery); }, [appliedQuery, tab, collectionId]);
  const [entitySorts, setEntitySorts] = useState<Record<"people" | "series", EntitySort>>(() => ({ people: loadEntitySort("people"), series: loadEntitySort("series") }));

  const sentSort = effectiveSort(criteria, rememberedSort);
  const search = useMemo(() => ({ ...criteria, sort: sentSort }), [criteria, sentSort]);
  const list = useWorkList({ search, scope: null, pagingMode, page: listPage, enabled: reachable && tab === "works" && shelf === null });

  const selection = useWorkSelection();
  const savedIds = useSavedIds(savedRevision);
  const leaveSelection = selection.leave;
  // 作品の一覧でなくなったら選択をやめる。絞り込みを変えただけなら、選んだまま続けられる。
  const selectable = tab === "works" && shelf === null && reachable;
  useEffect(() => { if (!selectable) leaveSelection(); }, [selectable, leaveSelection]);

  const move = (patch: Partial<LibraryPage>) => navigation.push({ page: { ...page, ...patch } });
  const changeCriteria = (next: PcSearchCriteria) => move({ criteria: next, listPage: 1 });

  const submitSearch = (query: string) => {
    if (!query && !appliedQuery) return;
    if (tab === "works") {
      changeCriteria({ ...criteria, text: query, sort: !ranksByRelevance(query) && criteria.sort === "standard" ? "remembered" : criteria.sort });
    } else if (inCollection) {
      move({ queries: { ...queries, members: query } });
    } else {
      move({ queries: { ...queries, [tab]: query } });
    }
  };

  const selectSort = (sort: PcSort) => {
    // 関連度はその場かぎり。それ以外は、いつもの順として覚える。
    if (sort === "standard") {
      navigation.replace({ page: { ...page, criteria: { ...criteria, sort }, listPage: 1 } });
    } else {
      onRememberedSortChange(sort);
      navigation.replace({ page: { ...page, criteria: { ...criteria, sort: "remembered" }, listPage: 1 } });
    }
    scrollMainToTop();
  };

  const selectEntitySort = (kind: "people" | "series", sort: EntitySort) => {
    saveEntitySort(kind, sort);
    setEntitySorts((old) => ({ ...old, [kind]: sort }));
    scrollMainToTop();
  };

  const filterCount = activeFilterCount(criteria);
  // 絞り込みで指定した順。関連度は条件ではなく、その場の表示なので含めない。
  const conditionSortLabel = criteria.sort !== "remembered" && criteria.sort !== "standard" ? sortLabels[criteria.sort] : null;
  const target = tab === "works" ? "作品" : tab === "people" ? "作者" : tab === "series" ? "シリーズ" : inCollection ? "コレクション内の作品" : "コレクション";

  if (shelf) return <ReadingShelf finished={shelf === "finished"} reachable={reachable} savedRevision={savedRevision} onOpenWork={onOpenWork} onOpenDetail={onOpenDetail} onSaved={onSaved} />;
  if (statusLoading) return <WorkListSkeleton />;
  if (!reachable) return <section className="empty-card pc-connection-empty"><h2>{status?.paired ? "サーバーのライブラリを開けません" : "サーバーのライブラリをつなぐ"}</h2><p>{status?.issue ? pcConnectionIssue(status) : "設定でサーバーとの接続を登録すると、作品がここに並びます。"}</p><button className="primary-button" onClick={onGoToSettings}>{status?.issue === "protocol_mismatch" ? "設定で更新を確かめる" : "設定で接続を確認"}</button></section>;



  const resultsTitle = criteria.text ? `「${criteria.text}」の検索結果` : filterCount === 1 && criteria.favorite ? "お気に入り" : filterCount === 1 && criteria.revision === "revised" ? "改稿あり" : filterCount === 1 && criteria.acquisition ? "要確認" : null;
  const onlyFavorite = Boolean(criteria.favorite) && filterCount === 1 && !criteria.text;
  const plainShelf = tab === "works" && !criteria.text && filterCount === 0 && listPage === 1;
  const filterChips: { key: string; text: string; clear: Partial<PcSearchCriteria> }[] = [];
  if (tab === "works") {
    if (criteria.source) filterChips.push({ key: "source", text: criteria.source === "fanbox" ? "FANBOX" : "pixiv", clear: { source: "" } });
    if (criteria.contentType) filterChips.push({ key: "type", text: contentTypeLabel(criteria.contentType), clear: { contentType: "" } });
    if (criteria.favorite) filterChips.push({ key: "favorite", text: "お気に入り", clear: { favorite: false } });
    if (criteria.author.length) filterChips.push({ key: "author", text: `作者: ${joinSearchTerms(criteria.author)}`, clear: { author: [] } });
    if (criteria.authorExclude.length) filterChips.push({ key: "authorExclude", text: `除外作者: ${joinSearchTerms(criteria.authorExclude)}`, clear: { authorExclude: [] } });
    if (criteria.tag.length) filterChips.push({ key: "tag", text: `タグ: ${joinSearchTerms(criteria.tag)}${criteria.tagMode === "or" ? "（いずれか）" : ""}`, clear: { tag: [] } });
    if (criteria.tagExclude.length) filterChips.push({ key: "tagExclude", text: `除外タグ: ${joinSearchTerms(criteria.tagExclude)}`, clear: { tagExclude: [] } });
    if (criteria.minChars || criteria.maxChars) filterChips.push({ key: "chars", text: `文字数: ${criteria.minChars || "0"}〜${criteria.maxChars || "上限なし"}`, clear: { minChars: "", maxChars: "" } });
    if (criteria.minAssets || criteria.maxAssets) filterChips.push({ key: "assets", text: `添付数: ${criteria.minAssets || "0"}〜${criteria.maxAssets || "上限なし"}`, clear: { minAssets: "", maxAssets: "" } });
    if (criteria.revision) filterChips.push({ key: "revision", text: REVISION_LABEL[criteria.revision], clear: { revision: "" } });
    if (criteria.edit) filterChips.push({ key: "edit", text: EDIT_LABEL[criteria.edit], clear: { edit: "" } });
    if (criteria.cover) filterChips.push({ key: "cover", text: criteria.cover === "has_cover" ? "表紙あり" : "表紙なし", clear: { cover: "" } });
    if (criteria.reading) filterChips.push({ key: "reading", text: { unread: "未読", reading: "読みかけ", finished: "読了" }[criteria.reading], clear: { reading: "" } });
    if (criteria.acquisition) filterChips.push({ key: "acquisition", text: "要確認", clear: { acquisition: "" } });
    if (criteria.dateFrom || criteria.dateTo) filterChips.push({ key: "date", text: `${dateFieldLabel(criteria.dateField)}: ${criteria.dateFrom || "指定なし"}〜${criteria.dateTo || "指定なし"}`, clear: { dateFrom: "", dateTo: "" } });
    if (conditionSortLabel) filterChips.push({ key: "sort", text: `並び順: ${conditionSortLabel}`, clear: { sort: "remembered" } });
  }

  return <>
    <div className="library-head">
    <SearchField value={input} label={`${target}を検索`} placeholder={tab === "works" ? "作品・作者・本文を検索" : `${target}を検索`} onChange={setInput} onSubmit={submitSearch} onSuggestion={tab === "works" && status?.shelf ? (item) => {
      // ほかの画面へ移る候補では、打ちかけの語を残さない。戻ったときに、絞られていない一覧と食い違う。
      setInput(appliedQuery);
      if (item.kind === "tag") navigation.openTag(item.value);
      else if ((item.kind === "author" || item.kind === "series") && item.source && item.sourceKey) navigation.openEntity(item.kind === "author" ? "person" : "series", item.source, item.sourceKey, item.label);
      else if (item.kind === "author") changeCriteria({ ...criteria, text: "", author: [item.label] });
      else if (item.kind === "title" && item.source) void lookupPcWork(item.source, item.value).then((work) => work ? onOpenWork(work) : submitSearch(item.label)).catch(() => submitSearch(item.label));
      else submitSearch(item.label);
    } : undefined}>
      {tab === "works" && <button type="button" className="filter-button" data-active={filterCount > 0 || undefined} aria-haspopup="dialog" aria-label={filterCount ? `絞り込み（${filterCount} 個の条件）` : "絞り込み"} onClick={() => setFilterOpen(true)}><Icons.filter aria-hidden="true" /><span className="tool-label" aria-hidden="true">絞り込み</span>{filterCount > 0 && <small aria-hidden="true">{filterCount}</small>}</button>}
      {tab === "works" && <SortMenu current={sentSort} relevance={ranksByRelevance(criteria.text)} onSelect={selectSort} conditionLabel={conditionSortLabel} />}
      {(tab === "people" || tab === "series") && <ChoiceMenu current={entitySorts[tab]} label={entitySortLabel(entitySorts[tab])} groups={entitySortGroups} onSelect={(sort) => selectEntitySort(tab, sort)} />}
    </SearchField>
    {filterChips.length > 0 && <div className="active-filters" aria-label="適用中の絞り込み">{filterChips.map((chip) => <button key={chip.key} type="button" className="active-filter" aria-label={`${chip.text}を解除`} onClick={() => changeCriteria({ ...criteria, ...chip.clear })}>{chip.text}<Icons.cancel aria-hidden="true" /></button>)}{filterChips.length > 1 && <button type="button" className="quiet-button active-filters-clear" onClick={() => changeCriteria({ ...defaultPcSearch, text: criteria.text })}>すべて解除</button>}</div>}
    {filterOpen && <FilterSheet criteria={criteria} onClose={() => setFilterOpen(false)} onSaveCondition={onSaveCondition} onApply={(next) => { setFilterOpen(false); changeCriteria(next); }} />}
    <nav className="library-tabs" ref={tabsRow} aria-label="ライブラリの種類">{tabs.map(([id, label]) => <button key={id} type="button" className={tab === id ? "active" : ""} aria-current={tab === id ? "page" : undefined} onClick={() => move({ tab: id, collectionId: null, listPage: 1 })}>{label}</button>)}</nav>
    </div>
    {tab === "people" && <EntityBrowser kind="people" query={queries.people} sort={entitySorts.people} onOpen={(entity) => navigation.openEntity("person", entity.source, entity.sourceKey, entity.displayName)} />}
    {tab === "series" && <EntityBrowser kind="series" query={queries.series} sort={entitySorts.series} onOpen={(entity) => navigation.openEntity("series", entity.source, entity.sourceKey, entity.displayName)} />}
    {tab === "collections" && !collectionId && <CollectionBrowser query={queries.collections} onOpen={(collection) => move({ collectionId: collection.id, queries: { ...queries, members: "" } })} />}
    {tab === "collections" && collectionId && <CollectionMembers collectionId={collectionId} query={queries.members} savedRevision={savedRevision} onOpenWork={onOpenWork} onOpenDetail={onOpenDetail} onSaved={onSaved} />}
    {tab === "works" && <>
      {/* 種類の切り替えより下に置く。上に置くと、作品以外へ切り替えたときに切り替えの列ごと動く。 */}
      {plainShelf && showContinue && <ContinueShelf items={continueItems} onOpen={onOpenWork} onAll={() => move({ shelf: "reading" })} />}
      <div className="results-bar">{resultsTitle && <h2>{resultsTitle}</h2>}<span>{list.total != null ? `${formatNumber(list.total)}件` : list.loading ? "" : `${list.items.length}件を表示`}<span className="results-sort">{list.total != null || !list.loading ? "・" : ""}{sentSort === "standard" ? relevanceLabel : sortLabels[sentSort]}</span></span>{list.items.length > 0 && <SelectButton selection={selection} />}</div>
      <SelectionBar selection={selection} items={list.items} more={list.hasMore ? list.first : undefined} total={list.total} onSaved={onSaved} savedIds={savedIds} onDeleteSaved={(works) => deleteSavedWorks(works).then(onSaved)} />
      {plainShelf && reachable && !list.loading && !list.error && !list.items.length ? <section className="empty-card"><h2>作品はまだありません</h2><p>pixiv や FANBOX から保存すると、ここに並びます。</p><button type="button" className="secondary-button" onClick={() => navigation.push({ page: { name: "saves", shared: null }, reader: null })}>作品を保存</button></section> :
      <WorkResults selection={selection} list={list} savedRevision={savedRevision} reachable={reachable} onOpenWork={onOpenWork} onOpenDetail={onOpenDetail} onSaved={onSaved} onPage={(next) => move({ listPage: next })} emptyTitle={onlyFavorite ? "お気に入りはまだありません" : criteria.favorite ? "お気に入りの作品が見つかりません" : "作品が見つかりません"} emptyHint={onlyFavorite ? "作品のハートを押すと、ここに並びます。" : criteria.favorite ? "お気に入りの登録と絞り込み条件を確認してください。" : unsearchable(criteria.text) ? "記号や絵文字だけでは探せません。文字を入れてください。" : "検索語や絞り込み条件を変えて試してください。"} />}
      {pagingMode === "pages" && !list.numbered && <p className="paging-relevance-hint">関連度順の検索は自動読み込みです。ページ番号を使うには並び順を選んでください。</p>}
    </>}
  </>;
}
