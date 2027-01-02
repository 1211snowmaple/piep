import type {
  MobileCollection, MobileCollectionMember, MobileEntity, MobileEntityDetail, MobileEntityFilter, MobileGroupNext, MobileGroupReading, MobileWorkNote, MobileEntityPage, MobileEntitySeriesPage,
  MobilePage, MobilePerson, MobileNextReads, MobileReadingOrder, MobileSeriesMembership, MobileVersion, MobileWork, MobileWorkPage,
  SEARCH_CONTENT_TYPES, SEARCH_SOURCES,
} from "@shared/mobileApi";
import { invoke } from "@tauri-apps/api/core";
import type { CollectionCoverMode } from "@shared/collectionCover";
import { markRead, nextReadRevision } from "./readFreshness";
import { trackSaving } from "./savingWorks";
import { listShelfCollections, listShelfEntities, listShelfEntitySeries, lookupShelfWork, connectedShelf, NO_SHELF, searchShelf, shelfCollectionDetail, shelfEntityDetail, shelfMetadata, shelfSuggestions, shelfWork, shelfWorkCollections, shelfWorkNeighbors, shelfWorkNextReads } from "./shelf";

export interface PcConnectionStatus {
  paired: boolean;
  reachable: boolean;
  url: string | null;
  deviceName: string | null;
  issue: "offline" | "local_network" | "certificate_changed" | "certificate_untrusted" | "secret_lost" | "protocol_mismatch" | "revoked" | "not_ready" | "remote_error" | "no_library" | null;
  capabilities: string[];
  /** 接続先が配信している棚。届かないとき・棚がまだ無いときは無い。 */
  shelf?: {
    scope: {
      libraryId: string;
      subjectId: string;
      syncEpoch: string;
      connectionGeneration: number;
    };
    readerBundle: boolean;
    mutations: boolean;
  };
}

const pcConnectionIssueText: Record<NonNullable<PcConnectionStatus["issue"]>, string> = {
  offline: "サーバーに接続できません。通信状態と、サーバーが動いているかを確認してください。",
  local_network: "端末が、このアプリからサーバーへの接続を止めています。設定の「サーバーとの接続」で許可してください。",
  certificate_changed: "サーバーの証明書が登録時と違います。接続先を確認して登録し直してください。",
  certificate_untrusted: "サーバーの証明書を確認できません。URL が正しいか確かめてください。",
  secret_lost: "この端末に保存した登録を読めません。登録し直してください。",
  protocol_mismatch: "サーバーとの接続形式が合いません。アプリとサーバーを、どちらも新しいバージョンにしてください。",
  revoked: "端末の登録が解除されました。デスクトップ版の「携帯を追加」で登録文字列を出し直して再登録してください。",
  not_ready: "サーバーはライブラリの準備中です。しばらくしてからもう一度試してください。",
  remote_error: "サーバーは応答していますが、作品を読み込めません。サーバーの状態を確認してください。",
  no_library: "この端末ではライブラリを開けません。デスクトップ版の「設定 → サーバー」で「今すぐ同期」を押し、「携帯」の欄でこの端末の「閲覧」にチェックを付けてください。",
};

export function pcConnectionIssue(status: PcConnectionStatus): string | null {
  if (!status.issue) return null;
  return pcConnectionIssueText[status.issue];
}

// サーバーから届く型は shared/mobileApi.ts（Rust の定義から生成）にある。
// ここでは、画面だけが持つ項目を足す。

/** 端末の読書記録を分ける棚と読み手。 */
export type ReadingScope = Pick<NonNullable<PcConnectionStatus["shelf"]>["scope"], "libraryId" | "subjectId">;

export function sameReadingScope(left: ReadingScope | null, right: ReadingScope | null): boolean {
  return left?.libraryId === right?.libraryId && left?.subjectId === right?.subjectId;
}

export type PcWork = MobileWork & {
  readingScope: ReadingScope;
  /** フロント側だけの取得順。お気に入りの書き込みより新しい応答を見分ける。 */
  readSequence?: number;
};

/** 端末に保存した版が、今サーバーにある版と同じか。版と編集の UUID で見る。 */
export function sameSavedVersion(work: Pick<PcWork, "snapshotId" | "editId">, saved: Pick<OfflineWork, "work">): boolean {
  return work.snapshotId === saved.work.snapshotId && (work.editId ?? null) === (saved.work.editId ?? null);
}

/** 棚に届かない接続で、棚を使う操作をしたとき。 */
const noShelf = () => Promise.reject(NO_SHELF);

export type PcEntity = MobileEntity;

export type PcEntityPage = MobileEntityPage;

export type PcEntitySeriesPage = MobileEntitySeriesPage;

export type PcEntityDetail = Omit<MobileEntityDetail, "collections" | "reading"> & { collections: PcCollection[]; reading: PcGroupReading | null; readSequence?: number };

/** シリーズや順序付きコレクションを、どこまで読んだか。 */
export type PcGroupReading = Omit<MobileGroupReading, "next"> & { next: (Omit<MobileGroupNext, "work"> & { work: PcWork }) | null };

export type PcCollection = Omit<MobileCollection, "coverMode"> & {
  coverMode: CollectionCoverMode;
  /** コレクションの棚の UUID。表紙は棚から引く。 */
  shelfLibrary?: string;
};

export type PcCollectionDetail = PcCollection & {
  members: (Omit<MobileCollectionMember, "work"> & { work: PcWork | null })[];
  reading: PcGroupReading | null;
};

export type PcReadingOrder = Omit<MobileReadingOrder, "previous" | "next"> & { previous: PcWork | null; next: PcWork | null };

/** 読み終えたあとに選ぶ候補の、一つのまとまり。 */
export type PcNextReads = Omit<MobileNextReads, "works"> & { works: { work: PcWork; sharedTags: string[] }[] };

export interface PcWorkScope {
  kind: "person" | "series";
  source: string;
  key: string;
}

export type PcSearchPage = Omit<MobileWorkPage, "items"> & { items: PcWork[] };

export interface PcSearchCriteria {
  text: string;
  source: "" | (typeof SEARCH_SOURCES)[number];
  contentType: "" | (typeof SEARCH_CONTENT_TYPES)[number];
  /** 作者とタグは一件ずつ。札で選んだタグは区切り文字を含んでいてもそのまま一件にする。 */
  author: string[];
  authorExclude: string[];
  favorite: boolean;
  tag: string[];
  tagExclude: string[];
  tagMode: "and" | "or";
  minChars: string;
  maxChars: string;
  minAssets: string;
  maxAssets: string;
  revision: "" | "revised" | "first_version";
  edit: "" | "edited" | "unedited";
  cover: "" | "has_cover" | "no_cover";
  reading: "" | "unread" | "reading" | "finished";
  /** 取得元で見つからない・画像が欠けたなどで、見て決める必要のある作品。 */
  acquisition: "" | "attention";
  dateField: "saved" | "published" | "updated";
  dateFrom: string;
  dateTo: string;
  // remembered は画面だけの値で「検索ボタン横のいつもの順に従う」。送る前に実際の順へ直す。
  sort: PcSort | "remembered";
}

// standard はサーバーの標準の順。検索語があれば関連度、シリーズの中ならシリーズの順になる。
/** 携帯で選べる作品の順。値はデスクトップと共通の `鍵:向き`（`@shared/sortOptions`）。 */
export type FixedSort =
  | "saved:desc" | "saved:asc" | "published:desc" | "published:asc"
  | "title:asc" | "title:desc" | "author:asc" | "author:desc"
  | "length:desc" | "length:asc" | "media:desc" | "media:asc" | "version:desc" | "version:asc";
export type PcSort = "standard" | FixedSort;

/** 作者やシリーズの中だけで使える順を足したもの。 */
export type PcWorkSort = PcSort | "series_order:asc" | "series_order:desc";
export type PcWorkSearch = Omit<PcSearchCriteria, "sort"> & { sort: PcWorkSort };

export const defaultPcSearch: PcSearchCriteria = { text: "", source: "", contentType: "", author: [], authorExclude: [], favorite: false, tag: [], tagExclude: [], tagMode: "and", minChars: "", maxChars: "", minAssets: "", maxAssets: "", revision: "", edit: "", cover: "", reading: "", acquisition: "", dateField: "saved", dateFrom: "", dateTo: "", sort: "remembered" };

/** 入力欄に書いた作者・タグを一件ずつに分ける。分けるのは自由入力だけ。 */
export function splitSearchTerms(text: string): string[] {
  return text.split(/[\n\r,、，]+/).map((part) => part.trim()).filter(Boolean);
}

/** 一件ずつの作者・タグを、入力欄や札に出す一続きの文字にする。 */
export function joinSearchTerms(terms: string[]): string {
  return terms.join("、");
}

/** 作品の保存した版。写しの ID で以前の版を棚から開く。 */
type PcVersion = MobileVersion;

/** 作品の画面と読む画面が使う、作品・作者・シリーズ・版。 */
export interface PcMetadata {
  work: PcWork;
  people: PcPerson[];
  series: PcSeriesMembership[];
  /** 古い順。 */
  versions: PcVersion[];
  /** 今の版の画像のうち、サーバーに無い数。 */
  missingImages: number;
  /** 要確認の理由。要確認でなければ空。 */
  hold: string | null;
  /** デスクトップ版で作った覚え書き。 */
  notes: MobileWorkNote[];
}

type PcPerson = MobilePerson;

type PcSeriesMembership = MobileSeriesMembership;

export type PcPage = MobilePage;

export interface OfflinePage extends PcPage {
  generation: string;
  readingScope: ReadingScope;
  snapshotId: string;
  editId: string | null;
}

export interface PcOutlineEntry {
  page: number;
  index: number;
  title: string;
}

interface PcAsset {
  mimeType: string;
  base64: string;
}

export interface OfflineWork {
  work: PcWork;
  people?: PcPerson[];
  series?: PcSeriesMembership[];
  savedAtMs: number;
  pageCount: number;
  collections?: PcCollection[];
  collectionPositions?: Record<string, number>;
  collectionCoverIds?: string[];
  hasAuthorCover?: boolean;
  hasSeriesCover?: boolean;
  authorCoverEntity?: { source: string; key: string } | null;
  seriesCoverEntity?: { source: string; key: string } | null;
}

/** 保存した作品の本文で見つかった箇所。page は 0 から数える。pages は語を含むページの数。 */
export interface OfflineTextHit {
  workId: string;
  page: number;
  snippet: string;
  pages: number;
}

export interface OfflineIssue {
  workId: string;
  issue: "offline_storage";
}

export const getPcStatus = () => invoke<PcConnectionStatus>("pc_connection_status");
export const pairPc = (payload: string, deviceName: string) => invoke<PcConnectionStatus>("pc_pair", { payload, deviceName });
export const disconnectPc = () => invoke<PcConnectionStatus>("pc_disconnect");
export const searchPcWorks = (criteria: PcWorkSearch, cursor: string | null = null, scope: PcWorkScope | null = null, offset: number | null = null, limit: number | null = null) => {
  const revision = nextReadRevision();
  // 画面表示用の名前などを Rust コマンドへ渡さない。入力は三つの識別子だけ。
  const entity = scope ? { kind: scope.kind, source: scope.source, key: scope.key } : null;
  const library = connectedShelf();
  if (!library) return noShelf();
  return searchShelf(library, criteria, cursor, entity, offset, limit).then((page) => {
    for (const work of page.items) markRead(work, revision);
    return page;
  });
};
export const listPcEntities = (kind: "people" | "series", text = "", offset = 0, sort?: { sort: string; order: string }, filter: MobileEntityFilter | null = null) => {
  const library = connectedShelf();
  if (!library) return noShelf();
  const revision = nextReadRevision();
  return listShelfEntities(library, kind, text, offset, sort, filter).then((page) => { for (const entity of page.items) markRead(entity, revision); return page; });
};
export const getPcEntityDetail = (kind: "people" | "series", source: string, key: string) => {
  const library = connectedShelf();
  const revision = nextReadRevision();
  return library ? shelfEntityDetail(library, kind, source, key).then((detail) => {
    if (detail.reading?.next) markRead(detail.reading.next.work, revision);
    return markRead(detail, revision);
  }) : noShelf();
};
export const listPcEntitySeries = (source: string, key: string, text: string, cursor: string | null, sort?: { sort: string; order: string }) => {
  const library = connectedShelf();
  if (!library) return noShelf();
  const revision = nextReadRevision();
  return listShelfEntitySeries(library, source, key, text, cursor, sort).then((page) => { for (const entity of page.items) markRead(entity, revision); return page; });
};
export const listPcCollections = () => {
  const library = connectedShelf();
  return library ? listShelfCollections(library) : noShelf();
};
export const getPcWorkCollections = (workId: string) => {
  const library = connectedShelf();
  return library ? shelfWorkCollections(library, workId) : Promise.resolve<PcCollection[]>([]);
};
export const getPcWorkNeighbors = (workId: string) => {
  const revision = nextReadRevision();
  const library = connectedShelf();
  if (!library) return Promise.resolve<PcReadingOrder[]>([]);
  return shelfWorkNeighbors(library, workId).then((orders) => {
    for (const { previous, next } of orders) for (const work of [previous, next]) if (work) markRead(work, revision);
    return orders;
  });
};
export const getPcNextReads = (workId: string) => {
  const revision = nextReadRevision();
  const library = connectedShelf();
  if (!library) return Promise.resolve<PcNextReads[]>([]);
  return shelfWorkNextReads(library, workId).then((groups) => {
    for (const group of groups) for (const found of group.works) markRead(found.work, revision);
    return groups;
  });
};
export const getPcCollection = (collectionId: string) => {
  const revision = nextReadRevision();
  const library = connectedShelf();
  if (!library) return noShelf();
  return shelfCollectionDetail(library, collectionId).then((collection) => {
    for (const member of collection.members) if (member.work) markRead(member.work, revision);
    if (collection.reading?.next) markRead(collection.reading.next.work, revision);
    return collection;
  });
};
export const getPcMetadata = (workId: string) => {
  const revision = nextReadRevision();
  return shelfMetadata(workId).then((metadata) => {
    markRead(metadata.work, revision);
    return metadata;
  });
};
export interface SearchSuggestion {
  kind: string;
  label: string;
  value: string;
  count: number | null;
  exactMatch?: boolean;
  source?: string | null;
  sourceKey?: string | null;
}
/** 検索欄の候補（題の候補の `sourceKey` は棚の作品の ID）。 */
export const searchPcSuggestions = (text: string): Promise<SearchSuggestion[]> => {
  const shelf = connectedShelf();
  return shelf ? shelfSuggestions(shelf, text) : Promise.resolve([]);
};
/** 取得元と ID から棚の作品を引く（本文の中のリンク・題の候補）。棚に無いときは失敗になる。 */
export const lookupPcWork = (source: string, key: string): Promise<PcWork | null> => {
  const shelf = connectedShelf();
  return shelf ? lookupShelfWork(shelf, source, key) : Promise.resolve(null);
};
/** Rust が返す保存版の一覧の行。作品は棚の一覧と同じ形で残っている。 */
type StoredOfflineWork = Omit<OfflineWork, "work"> & { work: MobileWork; readingScope: ReadingScope };

/** 保存版の行を画面の形にする。作品は一覧の一件と同じ変換を通す。 */
const offlineWork = ({ work, readingScope, ...saved }: StoredOfflineWork): OfflineWork => ({ ...saved, work: shelfWork(work, readingScope) });

export const listOfflineWorks = () => invoke<StoredOfflineWork[]>("offline_list_works").then((works) => works.map(offlineWork));
/** 端末に保存する。今つながっている棚から、読む画面と同じ組み立てで保存する。 */
export const saveOfflineWork = (workId: string) => {
  const library = connectedShelf();
  if (!library) return noShelf();
  return trackSaving(workId, invoke<StoredOfflineWork>("offline_save_shelf_work", { library, work: workId }).then(offlineWork));
};
export async function getOfflinePage(work: PcWork, page: number): Promise<OfflinePage> {
  const saved = await invoke<OfflinePage>("offline_get_page", { workId: work.id, page });
  if (!sameReadingScope(work.readingScope, saved.readingScope) || work.snapshotId !== saved.snapshotId || work.editId !== saved.editId) {
    throw new Error("端末の保存が更新されました。作品を開き直してください");
  }
  return saved;
}
export const getOfflineOutline = (workId: string, generation: string) => invoke<PcOutlineEntry[]>("offline_get_outline", { workId, generation });
export const getOfflineAsset = (workId: string, assetId: number, generation: string) => invoke<PcAsset>("offline_get_asset", { workId, assetId, generation });
export const deleteOfflineWork = (work: Pick<PcWork, "id" | "source" | "sourceId">) => invoke<void>("offline_delete_work", { workId: work.id, source: work.source, sourceId: work.sourceId });
/** 保存した作品が、この棚と利用者の同じ作品か。 */
export const sameWork = (left: PcWork, right: PcWork) => left.id === right.id && sameReadingScope(left.readingScope, right.readingScope);
export const searchOfflineText = (query: string) => invoke<OfflineTextHit[]>("offline_search_text", { query });
export const listOfflineIssues = () => invoke<OfflineIssue[]>("offline_list_issues");
export const deleteOfflineIssue = (workId: string) => invoke<void>("offline_delete_corrupt_work", { workId });

export function pcErrorMessage(error: unknown): string {
  if (typeof error === "object" && error && "message" in error && typeof error.message === "string") return error.message;
  return typeof error === "string" ? error : "サーバーとの通信に失敗しました";
}
