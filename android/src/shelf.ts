import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import type { MobileCollection, MobileCollectionDetail, MobileCollectionPage, MobileEntityDetail, MobileEntityFilter, MobileGroupReading, MobileNextReads, MobileReadingOrder, MobileSearchSuggestions, MobileWorkPage, MobileWork, MobileWorkDetail, MobileWatch, MobileCreatedCollection, MobileRevision } from "@shared/mobileApi";
import type { PcCollection, PcCollectionDetail, PcConnectionStatus, PcEntityDetail, PcGroupReading, PcEntityPage, PcEntitySeriesPage, PcMetadata, PcOutlineEntry, PcPage, PcNextReads, PcReadingOrder, PcSearchPage, PcWork, PcWorkSearch, ReadingScope, SearchSuggestion } from "./pcApi";

export type ShelfScope = NonNullable<PcConnectionStatus["shelf"]>["scope"];

/** 棚から開いた一冊。ページと画像は端末の中で組んである。 */
export interface OpenedShelfWork {
  key: string;
  entityId: string;
  view: { kind: "snapshot" | "edit"; id: string };
  edited: boolean;
  pageCount: number;
  sourcePageStarts: number[];
  totalPlainTextChars: number;
  outline: PcOutlineEntry[];
}

let scope: ShelfScope | null = null;
const opened = new Map<string, Promise<OpenedShelfWork>>();

/** 棚に届かない接続で、棚を使う操作をしたとき。 */
export const NO_SHELF = { code: "library_changed", message: "接続先のライブラリが変わりました。一覧を開き直してください" };
/** まだつながっていないとき。 */
export const SHELF_UNREACHABLE = { code: "offline", message: "サーバーにつながりません。つながると自動で読み込みます" };
/** 起動の直後に、接続の確認を待つ長さ。 */
const CONNECT_WAIT_MS = 8_000;
const connectListeners = new Set<() => void>();
const statusListeners = new Set<() => void>();
let statusKnown = false;
const READER_VIEW_CHANGED = { code: "reader_view_changed", message: "本文が変わりました。もう一度読み込んでください" };

function shelfKey(shelf: ShelfScope): string {
  return `${shelf.libraryId}/${shelf.subjectId}/${shelf.syncEpoch}/${shelf.connectionGeneration}`;
}

/**
 * 接続先が配信している棚を使う。接続や棚が変わったら、前の棚で開いたものは使わない。
 */
export function adoptShelf(status: PcConnectionStatus | null): void {
  const next = status?.reachable && status.shelf?.readerBundle ? status.shelf.scope : null;
  statusKnown = status !== null;
  if (next && scope && shelfKey(next) === shelfKey(scope)) return;
  scope = next;
  opened.clear();
  // 画面を描く途中で呼ばれるので、知らせるのは描き終えてから。
  const told = [...(statusKnown ? statusListeners : []), ...(next ? connectListeners : [])];
  if (told.length) queueMicrotask(() => { for (const listener of told) listener(); });
}

/** 棚につながるたびに呼ぶ。戻り値で外す。 */
export function onShelfConnected(listener: () => void): () => void {
  connectListeners.add(listener);
  return () => { connectListeners.delete(listener); };
}

/** 今の棚。接続をまだ確かめていなければ、結果が出るまで待つ。つながらなければ null。 */
export function shelfWhenConnected(): Promise<ShelfScope | null> {
  if (connectedShelf() || statusKnown) return Promise.resolve(connectedShelf());
  return new Promise((resolve) => {
    const settle = () => {
      window.clearTimeout(timer);
      statusListeners.delete(settle);
      resolve(connectedShelf());
    };
    const timer = window.setTimeout(settle, CONNECT_WAIT_MS);
    statusListeners.add(settle);
  });
}

/** 今つながっている棚。棚に届かない接続では null。 */
export function connectedShelf(): ShelfScope | null {
  return scope && isTauri() ? scope : null;
}

/** お気に入りを付け外しした結果。`conflict` は別の端末やデスクトップで先に変わっていたとき。 */
export interface ShelfFavorite {
  favorite: boolean;
  generation: string;
  conflict: boolean;
}

/**
 * 棚の作品のお気に入りを付け外しする。押すたびに新しい要求 UUID を作る（同じ要求を送り直しても
 * 一度だけ効く）。`expected` は画面が知っている更新世代で、違えば今の値が返る。
 */
export function setShelfFavorite(library: ShelfScope, work: string, expected: string, favorite: boolean): Promise<ShelfFavorite> {
  return invoke<ShelfFavorite>("pc_set_favorite", { library, work, request: crypto.randomUUID(), expected, favorite });
}

const edit = <T>(command: string, library: ShelfScope, args: Record<string, unknown>) => invoke<T>(command, { library, request: crypto.randomUUID(), ...args });

/** 作品の更新の監視を付け外しする。 */
export const setWorkWatching = (library: ShelfScope, work: string, watching: boolean) => edit<MobileWatch>("pc_watch_work", library, { work, watching });
/** 作者・シリーズの新作の監視を付け外しする。 */
export const setTargetWatching = (library: ShelfScope, kind: "author" | "series", source: string, key: string, watching: boolean) => edit<MobileWatch>("pc_watch_target", library, { kind, source, key, watching });
export const createCollection = (library: ShelfScope, title: string, works: string[]) => edit<MobileCreatedCollection>("pc_create_collection", library, { title, works });
export const changeCollection = (library: ShelfScope, collection: string, add: string[], remove: string[]) => edit<MobileCreatedCollection>("pc_change_collection", library, { collection, add, remove });

export function isCurrentShelf(library: ShelfScope): boolean {
  const current = connectedShelf();
  return current !== null && shelfKey(library) === shelfKey(current);
}

/** 一覧の問い合わせの鍵に足す。棚や接続が変われば、一覧も取り直す。 */
export function connectedShelfKey(): string | null {
  const shelf = connectedShelf();
  return shelf ? shelfKey(shelf) : null;
}

export async function shelfSuggestions(library: ShelfScope, text: string): Promise<SearchSuggestion[]> {
  const found = await invoke<MobileSearchSuggestions>("pc_suggest", { library, text });
  return found.items;
}

/** 取得元と ID から棚の作品を引く。棚に無ければ失敗する。 */
export async function lookupShelfWork(library: ShelfScope, source: string, key: string): Promise<PcWork> {
  return shelfWork(await invoke<MobileWork>("pc_lookup_work", { library, provider: source, key }), library);
}

/** 棚のコレクション。表紙は棚から引くので、棚の UUID を添える。 */
function shelfCollection(collection: MobileCollection, library: ShelfScope): PcCollection {
  return { ...collection, coverMode: collection.coverMode as PcCollection["coverMode"], shelfLibrary: library.libraryId };
}

const shelfReading = (reading: MobileGroupReading | null, library: ShelfScope): PcGroupReading | null => reading && { ...reading, next: reading.next && { ...reading.next, work: shelfWork(reading.next.work, library) } };

export async function listShelfEntities(library: ShelfScope, kind: "people" | "series", text: string, offset: number, sort?: { sort: string; order: string }, filter: MobileEntityFilter | null = null): Promise<PcEntityPage> {
  return invoke<PcEntityPage>("pc_entities", { library, kind, text, offset, view: { sort: sort?.sort ?? null, order: sort?.order ?? null, filter } });
}

export async function shelfEntityDetail(library: ShelfScope, kind: "people" | "series", source: string, key: string): Promise<PcEntityDetail> {
  const detail = await invoke<MobileEntityDetail>("pc_entity_detail", { library, kind, source, key });
  return { ...detail, reading: shelfReading(detail.reading, library), collections: detail.collections.map((collection) => shelfCollection(collection, library)) };
}

export async function listShelfEntitySeries(library: ShelfScope, source: string, key: string, text: string, cursor: string | null, sort?: { sort: string; order: string }): Promise<PcEntitySeriesPage> {
  return invoke<PcEntitySeriesPage>("pc_entity_series", { library, source, key, text, cursor, sort: sort?.sort ?? null, order: sort?.order ?? null });
}

export async function listShelfCollections(library: ShelfScope): Promise<PcCollection[]> {
  const items: PcCollection[] = [];
  let cursor: string | null = null;
  do {
    const page: MobileCollectionPage = await invoke("pc_collections", { library, cursor });
    for (const collection of page.items) items.push(shelfCollection(collection, library));
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

export async function shelfWorkCollections(library: ShelfScope, work: string): Promise<PcCollection[]> {
  const items = await invoke<MobileCollection[]>("pc_work_collections", { library, work });
  return items.map((collection) => shelfCollection(collection, library));
}

/** 読む順のある並びの中での位置と、前後の作品。 */
export async function shelfWorkNeighbors(library: ShelfScope, work: string): Promise<PcReadingOrder[]> {
  const items = await invoke<MobileReadingOrder[]>("pc_work_neighbors", { library, work });
  const place = (found: MobileWork | null) => found && shelfWork(found, library);
  return items.map((order) => ({ ...order, previous: place(order.previous), next: place(order.next) }));
}

/** 読み終えたあとに選ぶ候補。 */
export async function shelfWorkNextReads(library: ShelfScope, work: string): Promise<PcNextReads[]> {
  const groups = await invoke<MobileNextReads[]>("pc_work_next_reads", { library, work });
  return groups.map((group) => ({ ...group, works: group.works.map((found) => ({ ...found, work: shelfWork(found.work, library) })) }));
}

/** コレクションの画面。`collection` は棚の UUID。 */
export async function shelfCollectionDetail(library: ShelfScope, collection: string): Promise<PcCollectionDetail> {
  const { members, nextCursor, reading, ...summary } = await invoke<MobileCollectionDetail>("pc_collection", { library, collection, cursor: null });
  let cursor = nextCursor;
  while (cursor !== null) {
    const page: MobileCollectionDetail = await invoke("pc_collection", { library, collection, cursor });
    members.push(...page.members);
    cursor = page.nextCursor;
  }
  return { ...shelfCollection(summary, library), reading: shelfReading(reading, library), members: members.map((member) => ({ ...member, work: member.work ? shelfWork(member.work, library) : null })) };
}

/** 棚の作者のアイコン・ヘッダー、シリーズの表紙。 */
export function shelfEntityCoverPath(kind: "people" | "series", source: string, key: string, banner: boolean): string | null {
  const shelf = connectedShelf();
  return shelf ? `shelf-entity/${shelf.libraryId}/${kind}/${source}/${encodeURIComponent(key)}${banner ? "/banner" : ""}` : null;
}

/** 作品を取得したときの棚と利用者を、読書記録のために添える。 */
export function shelfWork(work: MobileWork, { libraryId, subjectId }: ReadingScope): PcWork {
  return { ...work, readingScope: { libraryId, subjectId } };
}

/** 一覧の一ページを棚から引く。 */
export async function searchShelf(library: ShelfScope, criteria: PcWorkSearch, cursor: string | null, entity: { kind: string; source: string; key: string } | null, offset: number | null, limit: number | null): Promise<PcSearchPage> {
  const page = await invoke<MobileWorkPage>("pc_search", { library, criteria, cursor, offset, limit, scope: entity });
  return { items: page.items.map((work) => shelfWork(work, library)), nextCursor: page.nextCursor, totalEstimate: page.totalEstimate, indexComplete: page.indexComplete };
}

/** 作品の画面を棚から引く。版の一覧には、以前の版を開くための版ごとの写しの ID を添える。 */
export async function shelfMetadata(workId: string): Promise<PcMetadata> {
  const library = connectedShelf();
  if (!library) throw NO_SHELF;
  const detail = await invoke<MobileWorkDetail>("pc_work", { library, work: workId });
  return {
    work: shelfWork(detail.work, library),
    people: detail.people,
    series: detail.series,
    versions: detail.versions,
    missingImages: detail.missingImages,
    hold: detail.hold,
    notes: detail.notes,
  };
}

/** 保存した一つの版の本文と作品情報。 */
export const shelfRevision = (library: ShelfScope, work: string, snapshot: string) => invoke<MobileRevision>("pc_work_revision", { library, work, snapshot });

/** 棚の作品の表紙。版の UUID を鍵にして、版が変われば取り直す。 */
export function shelfCoverPath(work: PcWork, large: boolean): string | null {
  const shelf = connectedShelf();
  if (!shelf) return null;
  return `shelf/${shelf.libraryId}/${work.id}/${work.snapshotId}${large ? "/large" : ""}`;
}

/**
 * 作品情報で確定した保存版か編集を、その情報を引いた棚で開く。
 * `fresh` は開き直すとき（端末が覚えておける冊数を超えて、組んだものが消えたとき）。
 */
export function openShelfWork(library: ShelfScope, work: Pick<PcWork, "id" | "snapshotId" | "editId">, fresh = false): Promise<OpenedShelfWork> {
  if (!isCurrentShelf(library)) return Promise.reject(NO_SHELF);
  const view: OpenedShelfWork["view"] = work.editId
    ? { kind: "edit", id: work.editId }
    : { kind: "snapshot", id: work.snapshotId };
  const id = `${shelfKey(library)}/${work.id}/${view.kind}/${view.id}`;
  const found = opened.get(id);
  if (found && !fresh) return found;
  const next = invoke<OpenedShelfWork>("pc_open", { scope: library, work: work.id, view }).then((document) => {
    if (!isCurrentShelf(library)) throw NO_SHELF;
    if (document.entityId !== work.id || document.view.kind !== view.kind || document.view.id !== view.id) throw READER_VIEW_CHANGED;
    return document;
  });
  opened.set(id, next);
  // 失敗した要求は覚えない。同じ鍵を開き直していたら、新しい要求を残す。
  void next.catch(() => { if (opened.get(id) === next) opened.delete(id); });
  return next;
}

export const shelfPage = (document: OpenedShelfWork, page: number) => invoke<PcPage>("pc_page", { key: document.key, page });

/** 本文の挿絵。部分実体の受け取りとハッシュの確認は Rust 側で済ませる。 */
export function shelfImageUrl(document: OpenedShelfWork, assetId: number): string | null {
  if (!isTauri()) return null;
  return convertFileSrc(`shelf-page/${document.key}/${assetId}`, "pcimg");
}
