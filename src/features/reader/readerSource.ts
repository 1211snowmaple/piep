import type { SharedLine } from "@shared/readerAnchor";
import { shelfContent, shelfOutline, shelfReadingPosition, shelfSearchContent, shelfSetReadingPosition, shelfWork, shelfBodyUrl, staleEditBaseOf, type ShelfReadingState, type ShelfWork } from "@/services/shelfApi";
import type { ReaderContentPage, ReaderOutlineEntry, ReaderSearchHit } from "@/types/library";

/** 読む画面の頭に出す作品の情報。 */
interface ReaderHead {
  /** 作品の画面の ID（棚は UUID、プレビューの見本は短い文字列）。読書位置・しおりもこれで引く。 */
  id: string;
  title: string;
  authorName: string;
  source: string;
  sourceId: string;
  contentType: string;
  /** 取得元の作者の ID。元ページの URL に使う。 */
  authorKey: string;
  /** 取得元のシリーズの ID。 */
  seriesKey: string | null;
  seriesTitle: string | null;
  sourceCreatedAt: string | null;
  textLength: number;
  currentVersion: number;
  /** 選べる版の番号（新しい順）。 */
  versions: number[];
  /** 今読む本文が編集版か。 */
  isEdited: boolean;
  /** 編集版の基準の版が今の版より古いとき、その版。 */
  staleEditBase: number | null;
  favorite: boolean;
}

/** 作品の頭。 */
interface ReaderHeadData {
  head: ReaderHead;
}

/**
 * 作品の頭の問い合わせ。作品の画面と同じ鍵・同じ形で持ち、読む画面は `select` で読み替える。
 */
interface ReaderHeadQuery {
  queryKey: readonly unknown[];
  queryFn: () => Promise<unknown>;
  select: (data: unknown) => ReaderHeadData;
}

export interface ReaderSource {
  /** 問い合わせの鍵。棚は UUID、見本は短い文字列。読書位置・しおりは頭の `id` で引く。 */
  key: string;
  head: ReaderHeadQuery;
  /** 本文の一ページ。`version` が null なら今読む本文、`page` は 0 から。 */
  page(version: number | null, page: number): Promise<ReaderContentPage>;
  outline(version: number | null): Promise<ReaderOutlineEntry[]>;
  search(term: string, version: number | null): Promise<ReaderSearchHit[]>;
  /** 本文の `data-local-path` を URL にする。 */
  assetUrl(localPath: string | null | undefined): string | null;
  /**
   * 棚の読書位置（棚の作品だけ）。ページは 1 から、
   * `ratio` はそのページの中の割合、`line` は画面の上端にあった行。この端末の細かい位置は端末の記録に残す。
   */
  shelfReading?: {
    read(version: number | null): Promise<ShelfReadingState>;
    /** ページが null なら、読書中の位置を消す。 */
    write(version: number | null, page: number | null, ratio: number, line: SharedLine | null, finished: boolean, expected: string): Promise<string>;
  };
}

function shelfHead(work: ShelfWork): ReaderHead {
  return {
    id: work.id,
    title: work.title,
    authorName: work.author_name,
    source: work.provider,
    sourceId: work.external_key,
    contentType: work.content_type,
    authorKey: work.authorKey ?? "",
    seriesKey: work.seriesKey,
    seriesTitle: work.series_title,
    sourceCreatedAt: work.published_at === null ? null : new Date(work.published_at).toISOString(),
    textLength: work.text_length,
    currentVersion: work.version_number,
    versions: [...new Set(work.versions.map((item) => item.version))].sort((left, right) => right - left),
    isEdited: work.edit_id !== null,
    staleEditBase: staleEditBaseOf(work),
    favorite: work.favorite,
  };
}

/**
 * 棚の作品。版の番号は、その番号の版の保存状態（snapshot）に読み替えて渡す。番号の無い版は
 * 今読む本文（有効な編集があればそれ）。
 */
export function shelfReaderSource(id: string): ReaderSource {
  // 版の番号を読み替えるのにも同じ作品の頭を使う。
  let work: Promise<ShelfWork> | null = null;
  const load = () => {
    work ??= shelfWork(id).catch((error: unknown) => { work = null; throw error; });
    return work;
  };
  const snapshotOf = async (version: number | null): Promise<string | null> => {
    if (version === null) return null;
    const found = (await load()).versions.find((item) => item.version === version);
    if (!found) throw new Error(`第${version}版は保存されていません`);
    return found.snapshot;
  };
  return {
    key: id,
    head: {
      queryKey: ["shelf-work", id],
      // 画面が読み直すときは棚から取り直す。覚えたままだと、読んでいる間に増えた版を選べない。
      queryFn: () => { work = null; return load(); },
      select: (data) => ({ head: shelfHead(data as ShelfWork) }),
    },
    page: async (version, page) => {
      const content = await shelfContent(id, await snapshotOf(version), page);
      return { ...content, plainText: "" };
    },
    outline: async (version) => shelfOutline(id, await snapshotOf(version)),
    search: async (term, version) => shelfSearchContent(id, await snapshotOf(version), term),
    assetUrl: shelfBodyUrl,
    shelfReading: {
      read: async (version) => shelfReadingPosition(id, await snapshotOf(version)),
      write: async (version, page, ratio, line, finished, expected) => shelfSetReadingPosition(id, await snapshotOf(version), page, ratio, line, finished, expected),
    },
  };
}
