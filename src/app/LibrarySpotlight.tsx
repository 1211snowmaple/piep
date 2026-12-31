import { useState, type ReactNode } from "react";
import { ActionIcon, Button, Group, Highlight, Kbd, Loader, Tabs, Text } from "@mantine/core";
import { useDebouncedValue } from "@mantine/hooks";
import { Spotlight, spotlight, type SpotlightActionData } from "@mantine/spotlight";
import { useQuery } from "@tanstack/react-query";
import { useAppNavigate } from "@/app/router";
import { LIBRARY_SHELVES } from "@/app/libraryShelves";
import { Icons, IconSize, SHELF_ICON, type LucideIcon } from "@/lib/icons";
import { searchShelf, shelfEntry } from "@/features/library/shelf";
import { MATCH_FIELD_LABELS } from "@/features/library/matchLabels";
import { savedSearchSummary } from "@/features/library/libraryFilters";
import { searchSuggestionAction } from "@/features/library/searchSuggestion";
import { filterCollections } from "@/features/collections/filterCollections";
import { workCollectionsQueryOptions } from "@/features/collections/collectionQueries";
import { useDefaultSearchMode } from "@/lib/searchPreferences";
import { SearchMethodMenu } from "@/components/SearchMethodMenu";
import { WorkCover } from "@/components/WorkCover";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { errorMessage, formatDateNumeric, formatNumber } from "@/lib/format";
import { listSavedSearches } from "@/services/savedSearchApi";
import { shelfContinueReading, shelfSearchSuggest } from "@/services/shelfApi";
import { shelfCounts } from "@/services/shelfHealthApi";
import { countSavedDeferredUpdateCandidatesCommand } from "@/services/updateJobApi";
import type { LibrarySearchMode, SearchResult, ShelfEntry } from "@/types/library";

const WORKS_SHOWN = 6;
const READING_SHOWN = 3;
const COLLECTIONS_SHOWN = 2;

/** 印・名前・右端の添え書きの、一行の項目。 */
function PlainAction({ id, label, aside, icon: Icon, onClick }: { id: string; label: ReactNode; aside?: ReactNode; icon: LucideIcon; onClick: () => void }) {
  return (
    <Spotlight.Action id={id} className="global-search__plain" onClick={onClick}>
      <Icon size={IconSize.nav} aria-hidden />
      <span className="global-search__plain-label">{label}</span>
      {aside && <span className="global-search__plain-aside">{aside}</span>}
    </Spotlight.Action>
  );
}

/** 題と作者のほかに一致した所。題で一致したなら、題の印だけで分かる。 */
function MatchNote({ work }: { work: ShelfEntry }) {
  const version = work.matchedVersion ?? null;
  const hit = work.matchHighlights?.find((item) => item.field !== "title" && item.field !== "author_name" && item.segments.some((segment) => segment.matched));
  if (version === null && !hit) return null;
  const label = version === null ? `${MATCH_FIELD_LABELS[hit!.field] ?? hit!.field}に一致` : `過去の第${version}版に一致`;
  return (
    <span className="global-search__match">
      <b>{label}</b>
      {hit && <span>{hit.segments.map((segment, index) => segment.matched ? <mark key={index}>{segment.text}</mark> : segment.text)}</span>}
    </span>
  );
}

function WorkAction({ work, query, onOpen, onRead }: { work: ShelfEntry; query: string; onOpen: () => void; onRead: () => void }) {
  const author = work.personName || work.authorName;
  return (
    // 読むボタンは項目の中に入れない。ボタンの中のボタンは、支援技術からは一つにしか見えない。
    <div className="global-search__row">
      <Spotlight.Action className="global-search__work" aria-label={`${work.title} ${author}`} id={`work-${work.id}`} onClick={onOpen}>
        <span className="global-search__cover"><WorkCover work={work} variant="compact" /></span>
        <div className="global-search__work-body">
          <Highlight highlight={query} className="global-search__work-title" title={work.title}>{work.title}</Highlight>
          <div className="global-search__work-meta">
            <span className="global-search__work-who"><span className="global-search__work-author" title={author}>{author}</span><ProviderMark provider={work.source} compact /><MatchNote work={work} /></span>
            <span className="global-search__work-date"><Icons.publishedDate size={IconSize.inline} /><span>{formatDateNumeric(work.sourceUpdatedAt || work.sourceCreatedAt || work.savedAt)}</span></span>
            <span className="global-search__work-length"><Icons.textLength size={IconSize.inline} /><span>{formatNumber(work.textLength)}字</span></span>
            <span className="global-search__work-version">{work.currentVersion > 1 ? `${work.currentVersion}版` : ""}</span>
          </div>
        </div>
      </Spotlight.Action>
      <ActionIcon className="global-search__read" variant="subtle" color="gray" size={32} tabIndex={-1} aria-label={`${work.title}を読む`} title="読む" onClick={() => { spotlight.close(); onRead(); }}><Icons.read size={IconSize.action} /></ActionIcon>
    </div>
  );
}

/** まずライブラリの検索。コマンドは専用のモードに分ける。 */
export function LibrarySpotlight({ actions }: { actions: SpotlightActionData[] }) {
  const navigate = useAppNavigate();
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState("library");
  const [opened, setOpened] = useState(false);
  const [composing, setComposing] = useState(false);
  const [includeHistory, setIncludeHistory] = useState(false);
  const [method, setMethod] = useState<LibrarySearchMode | null>(null);
  const [defaultMode] = useDefaultSearchMode();
  const requestedMethod = method ?? defaultMode;
  const searchMode = includeHistory && requestedMethod === "semantic" ? "smart" : requestedMethod;
  const typed = query.trim().slice(0, 500);
  const [debounced] = useDebouncedValue(typed, 200);
  const current = typed === debounced;
  const searching = opened && mode === "library" && Boolean(debounced) && !composing;
  const results = useQuery({
    queryKey: ["launcher-library", debounced, searchMode, includeHistory],
    queryFn: (): Promise<Pick<SearchResult, "items" | "totalEstimate">> => searchShelf({ text: debounced, limit: WORKS_SHOWN, searchMode, versionScope: includeHistory ? "all" : "current" }),
    enabled: searching,
    staleTime: 30_000, gcTime: 60_000,
  });
  const suggestions = useQuery({
    queryKey: ["search-suggest", debounced],
    queryFn: async () => (await shelfSearchSuggest(debounced, 8)).items,
    enabled: searching,
    staleTime: 5 * 60_000, gcTime: 60_000,
  });
  const collections = useQuery({ ...workCollectionsQueryOptions(), enabled: searching, staleTime: 30_000 });
  // 何も打っていないときの入口。
  const starting = opened && mode === "library" && !typed;
  const savedSearches = useQuery({ queryKey: ["saved-searches"], queryFn: listSavedSearches, enabled: starting, staleTime: 60_000 });
  const counts = useQuery({ queryKey: ["library-shelf-counts"], queryFn: shelfCounts, enabled: starting, staleTime: 30_000 });
  const attention = useQuery({ queryKey: ["deferred-candidate-count"], queryFn: countSavedDeferredUpdateCandidatesCommand, enabled: starting, staleTime: 30_000 });
  const reading = useQuery({ queryKey: ["dashboard", "continue-reading"], queryFn: () => shelfContinueReading(4), enabled: starting, staleTime: 0 });

  const openResults = () => navigate(`/library?q=${encodeURIComponent(typed)}&intent=${searchMode}${includeHistory ? "&versions=all" : ""}`, { scroll: "top" });
  const openWork = (work: ShelfEntry) => navigate(`/works/${work.id}`);
  const readWork = (work: ShelfEntry) => navigate(`/reader/${work.id}${(work.matchedVersion ?? null) === null ? "" : `?version=${work.matchedVersion}`}`);
  const fold = (text: string) => text.toLocaleLowerCase("ja-JP");
  const matchingActions = actions.filter((action) => fold(`${action.label} ${action.description ?? ""}`).includes(fold(query.trim())));
  const works = results.data?.items.slice(0, WORKS_SHOWN) ?? [];
  const total = results.data?.totalEstimate ?? null;
  const people = (suggestions.data ?? []).filter((item) => (item.kind === "author" || item.kind === "series") && searchSuggestionAction(item).kind === "navigate").slice(0, 4);
  const tags = (suggestions.data ?? []).filter((item) => item.kind === "tag").slice(0, 3);
  const bundles = filterCollections(collections.data ?? [], debounced).slice(0, COLLECTIONS_SHOWN);
  const countOf = (value: number | undefined) => value === undefined ? undefined : `${formatNumber(value)}作品`;

  const found = <>
    <PlainAction id="search-results" label={<b className="global-search__all">「{typed}」の検索結果をすべて表示</b>} aside={current && total !== null ? `${formatNumber(total)}作品` : undefined} icon={Icons.search} onClick={openResults} />
    {/* 語を打ち終えるまでは前の語の結果を消し、違う語の結果を開かせない。 */}
    {current && !composing && <>
      {works.length > 0 && <Spotlight.ActionsGroup label="作品">
        {works.map((work) => <WorkAction key={work.id} work={work} query={typed} onOpen={() => openWork(work)} onRead={() => readWork(work)} />)}
      </Spotlight.ActionsGroup>}
      {people.length + bundles.length > 0 && <Spotlight.ActionsGroup label="作者・シリーズ・コレクション">
        {people.map((item) => {
          const action = searchSuggestionAction(item);
          const unit = item.kind === "author" ? "作品" : "話";
          return <PlainAction key={`${item.kind}:${item.source}:${item.sourceKey}`} id={`${item.kind}-${item.source}-${item.sourceKey}`} icon={item.kind === "author" ? Icons.person : Icons.series}
            label={<Highlight component="span" highlight={typed}>{item.label}</Highlight>}
            aside={`${item.kind === "author" ? "作者" : "シリーズ"}${typeof item.count === "number" ? `・${formatNumber(item.count)}${unit}` : ""}`}
            onClick={() => { if (action.kind === "navigate") navigate(action.target); }} />;
        })}
        {bundles.map((item) => <PlainAction key={item.id} id={`collection-${item.id}`} icon={Icons.collection} label={<Highlight component="span" highlight={typed}>{item.name}</Highlight>} aside={`コレクション・${formatNumber(item.memberCount)}作品`} onClick={() => navigate(`/collections/${item.id}`)} />)}
      </Spotlight.ActionsGroup>}
      {tags.length > 0 && <Spotlight.ActionsGroup label="絞り込み">
        {tags.map((item) => <PlainAction key={item.value} id={`tag-${item.value}`} icon={Icons.tag} label={<>タグ「<Highlight component="span" highlight={typed}>{item.label}</Highlight>」の作品</>} aside={countOf(item.count ?? undefined)} onClick={() => navigate(`/library?tag=${encodeURIComponent(item.label)}`, { scroll: "top" })} />)}
      </Spotlight.ActionsGroup>}
    </>}
    {(results.isFetching || !current) && !works.length && <Spotlight.Empty><Loader size={18} aria-hidden />検索しています</Spotlight.Empty>}
    {current && !results.isFetching && results.error && <Spotlight.Empty role="alert">
      <Icons.failure size={IconSize.nav} className="global-search__failure" aria-hidden />
      検索できませんでした
      <span>{errorMessage(results.error)}</span>
      <Button variant="default" leftSection={<Icons.retry size={IconSize.menu} />} onClick={() => void results.refetch()}>再試行</Button>
    </Spotlight.Empty>}
    {current && !results.isFetching && results.isSuccess && !works.length && <Spotlight.Empty>
      一致する作品はありません
      <span>検索結果の画面では、検索方法や条件を変えて探せます</span>
      <Button variant="default" onClick={() => { spotlight.close(); openResults(); }}>検索結果の画面を開く</Button>
    </Spotlight.Empty>}
  </>;

  const start = <>
    {Boolean(savedSearches.data?.length) && <Spotlight.ActionsGroup label="保存した検索">
      {savedSearches.data!.slice(0, 5).map((item) => <PlainAction key={item.id} id={`saved-${item.id}`} label={item.name} aside={savedSearchSummary(item)} icon={Icons.savedSearchItem} onClick={() => navigate(`/library?saved=${item.id}`, { scroll: "top" })} />)}
    </Spotlight.ActionsGroup>}
    <Spotlight.ActionsGroup label="作品の状態">
      {LIBRARY_SHELVES.filter((item) => item.value !== "all").map((item) => <PlainAction key={item.value} id={`shelf-${item.value}`} label={item.label} aside={countOf(counts.data?.[item.value as Exclude<typeof item.value, "all">])} icon={SHELF_ICON[item.value]} onClick={() => navigate(`/library?${item.search}`, { scroll: "top" })} />)}
      <PlainAction id="attention" label="要確認" aside={countOf(attention.data)} icon={SHELF_ICON.attention} onClick={() => navigate("/library?acquisition=attention", { scroll: "top" })} />
    </Spotlight.ActionsGroup>
    {Boolean(reading.data?.length) && <Spotlight.ActionsGroup label="続きを読む">
      {reading.data!.slice(0, READING_SHOWN).map((row) => { const work = shelfEntry(row); return <WorkAction key={work.id} work={work} query="" onOpen={() => readWork(work)} onRead={() => readWork(work)} />; })}
    </Spotlight.ActionsGroup>}
  </>;

  const commands = matchingActions.length
    ? [...new Set(matchingActions.map((action) => action.group ?? "画面・操作"))].map((group) => <Spotlight.ActionsGroup key={group} label={group}>{matchingActions.filter((action) => (action.group ?? "画面・操作") === group).map(({ group: _group, ...action }) => <Spotlight.Action {...action} key={action.id} />)}</Spotlight.ActionsGroup>)
    : <Spotlight.Empty>一致する画面・操作はありません</Spotlight.Empty>;

  return <Spotlight.Root size={680} zIndex={1000} shortcut={null} attributes={{ content: { "aria-label": "検索と画面移動" } }} query={query} onQueryChange={setQuery} onSpotlightOpen={() => setOpened(true)} onCompositionStartCapture={() => setComposing(true)} onCompositionEndCapture={() => setComposing(false)} onKeyDownCapture={(event) => { if ((composing || event.nativeEvent.isComposing) && event.key === "Enter") event.stopPropagation(); }} onSpotlightClose={() => { setOpened(false); setQuery(""); setComposing(false); setMethod(null); }} maxHeight="none" yOffset={56} classNames={{ body: "global-search" }}>
    <div className="global-search__field">
      <Spotlight.Search data-autofocus aria-label={mode === "library" ? "ライブラリ全体を検索" : "画面・操作を検索"} placeholder={mode === "library" ? searchMode === "semantic" ? "内容の近い作品を検索" : "タイトル、作者、タグ、本文を検索" : "設定、保存、更新などを検索"} leftSection={mode === "library" ? <SearchMethodMenu value={searchMode} onChange={setMethod} includeHistory={includeHistory} onHistoryChange={setIncludeHistory} /> : <Icons.search size={IconSize.nav} />} leftSectionWidth={52} leftSectionPointerEvents="all" maxLength={500} />
      <ActionIcon variant="subtle" color="gray" size={32} aria-label="検索を閉じる" onClick={() => spotlight.close()}><Icons.cancel size={IconSize.nav} /></ActionIcon>
    </div>
    <Tabs value={mode} onChange={(value) => setMode(value ?? "library")} className="global-search__tabs">
      <Tabs.List grow aria-label="検索する場所"><Tabs.Tab value="library">ライブラリ</Tabs.Tab><Tabs.Tab value="commands">画面・操作</Tabs.Tab></Tabs.List>
    </Tabs>
    <Spotlight.ActionsList>{mode === "commands" ? commands : typed ? found : start}</Spotlight.ActionsList>
    <Spotlight.Footer><Group gap="md" justify="flex-end" wrap="nowrap" className="global-search__keys">
      <span><Kbd size="xs">↑</Kbd><Kbd size="xs">↓</Kbd><Text size="xs" c="dimmed">選ぶ</Text></span><span><Kbd size="xs">Enter</Kbd><Text size="xs" c="dimmed">開く</Text></span><span><Kbd size="xs">Esc</Kbd><Text size="xs" c="dimmed">閉じる</Text></span>
    </Group></Spotlight.Footer>
  </Spotlight.Root>;
}
