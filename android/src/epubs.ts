import { useEffect, useSyncExternalStore } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { MobileEpub, MobileEpubOrder } from "@shared/mobileApi";
import { showNotice } from "./editNotice";
import { connectedShelf, connectedShelfKey, NO_SHELF } from "./shelf";
import { pcErrorMessage } from "./pcApi";

const POLL_MS = 3_000;
const booksKey = "epubs";
const downloadedKey = "epubs-downloaded";
const optionsKey = "piep.epub-options";

export type EpubTarget = Pick<MobileEpubOrder, "kind" | "targetId"> & { title: string };
export type EpubOptions = Pick<MobileEpubOrder, "template" | "writingMode" | "shrinkImages">;
/** 端末に受け取った本。 */
export type DownloadedEpub = { requestId: string; title: string; fileName: string; size: number };
/** 一覧の一冊。サーバーの期限が過ぎても、受け取った本は残る。 */
export type EpubItem = { requestId: string; title: string; server: MobileEpub | null; downloaded: DownloadedEpub | null };

const defaultOptions: EpubOptions = { template: "auto", writingMode: null, shrinkImages: true };

/** 前に選んだ書き出し方を、次も使う。 */
export function loadEpubOptions(): EpubOptions {
  try {
    const saved = JSON.parse(localStorage.getItem(optionsKey) ?? "null") as Partial<EpubOptions> | null;
    return {
      template: ["auto", "default", "pixiv", "fanbox"].includes(saved?.template ?? "") ? saved!.template! : defaultOptions.template,
      writingMode: saved?.writingMode === "vertical" || saved?.writingMode === "horizontal" ? saved.writingMode : null,
      shrinkImages: saved?.shrinkImages !== false,
    };
  } catch { return defaultOptions; }
}

/** 送り直しても一度しか作られないよう、依頼の番号は押したときに決める。 */
export async function orderEpub(client: QueryClient, target: Pick<EpubTarget, "kind" | "targetId">, options: EpubOptions): Promise<void> {
  const library = connectedShelf();
  if (!library) throw NO_SHELF;
  localStorage.setItem(optionsKey, JSON.stringify(options));
  const order: MobileEpubOrder = { requestId: crypto.randomUUID(), kind: target.kind, targetId: target.targetId, ...options };
  const book = await invoke<MobileEpub>("pc_order_epub", { library, order });
  client.setQueryData<MobileEpub[]>([booksKey, connectedShelfKey()], (books) => [book, ...(books ?? []).filter((other) => other.requestId !== book.requestId)]);
  void client.invalidateQueries({ queryKey: [booksKey] });
}

/** ダウンロードの進み。画面を移っても続くので、画面の外に置く。 */
const downloads = new Map<string, number>();
const listeners = new Set<() => void>();
let version = 0;
let following = false;
function tell() { version += 1; for (const listener of listeners) listener(); }

function follow() {
  if (following || !isTauri()) return;
  following = true;
  void listen<{ requestId: string; done: number }>("epub-download-progress", ({ payload }) => {
    if (!downloads.has(payload.requestId)) return;
    downloads.set(payload.requestId, payload.done);
    tell();
  });
}

export function useEpubDownloads(): ReadonlyMap<string, number> {
  useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => version);
  return downloads;
}

export async function downloadEpub(client: QueryClient, book: MobileEpub): Promise<void> {
  const library = connectedShelf();
  if (!library || downloads.has(book.requestId)) return;
  follow();
  downloads.set(book.requestId, 0);
  tell();
  try {
    await invoke("pc_download_epub", { library, book });
    showNotice("EPUBをダウンロードしました", false, { label: "開く", run: () => openEpub(book.requestId) });
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== "canceled") showNotice(pcErrorMessage(error));
  } finally {
    await client.invalidateQueries({ queryKey: [downloadedKey] });
    downloads.delete(book.requestId);
    tell();
  }
}

export const cancelEpubDownload = (requestId: string) => void invoke("pc_cancel_epub_download", { book: requestId });

/** 書き出しを中止するか、済んだ行を片付ける。端末に受け取った本は消さない。 */
export async function removeEpub(client: QueryClient, requestId: string): Promise<void> {
  const library = connectedShelf();
  if (!library) throw NO_SHELF;
  const books = await invoke<MobileEpub[]>("pc_remove_epub", { library, book: requestId });
  client.setQueryData([booksKey, connectedShelfKey()], books);
}

export async function deleteEpub(client: QueryClient, requestId: string): Promise<void> {
  await invoke("epub_delete", { book: requestId });
  await client.invalidateQueries({ queryKey: [downloadedKey] });
}

type BookBridge = { open: (id: string) => string; share: (id: string) => string; save: (id: string) => string };
type BookWindow = Window & { piepAndroidBooks?: BookBridge; piepAndroidBookSaved?: (saved: boolean) => void };

function hand(requestId: string, way: keyof BookBridge): void {
  const bridge = (window as BookWindow).piepAndroidBooks;
  const answer = bridge?.[way](requestId);
  if (answer === "no_app") showNotice("EPUBを開けるアプリがありません");
  else if (answer !== "started") showNotice("この端末にEPUBが見つかりません");
}

export const openEpub = (requestId: string) => hand(requestId, "open");
export const shareEpub = (requestId: string) => hand(requestId, "share");
export function saveEpubToFolder(requestId: string): void {
  (window as BookWindow).piepAndroidBookSaved = (saved) => showNotice(saved ? "端末のフォルダーに保存しました" : "保存できませんでした。空き容量を確認してください", !saved);
  hand(requestId, "save");
}

const pending = (book: MobileEpub) => book.status === "waiting" || book.status === "building";

function useServerEpubs() {
  const shelf = connectedShelf();
  return useQuery({
    queryKey: [booksKey, connectedShelfKey()],
    queryFn: () => invoke<MobileEpub[]>("pc_epubs", { library: shelf }),
    enabled: shelf !== null,
    staleTime: 0,
    retry: false,
    refetchInterval: ({ state: { data } }) => data?.some(pending) ? POLL_MS : false,
  });
}

/** 頼んだ本と受け取った本。新しい順。 */
export function useEpubs(): EpubItem[] {
  const server = useServerEpubs().data ?? [];
  const local = useQuery({ queryKey: [downloadedKey], queryFn: () => invoke<DownloadedEpub[] | null>("epub_downloaded"), staleTime: Infinity }).data ?? [];
  const own = new Map(local.map((book) => [book.requestId, book]));
  const known = new Set(server.map((book) => book.requestId));
  return [
    ...server.map((book) => ({ requestId: book.requestId, title: book.title, server: book, downloaded: own.get(book.requestId) ?? null })),
    ...local.filter((book) => !known.has(book.requestId)).map((book) => ({ requestId: book.requestId, title: book.title, server: null, downloaded: book })),
  ];
}

/** 書き出しに失敗したまま残っている本の数。 */
export const useFailedEpubs = () => useServerEpubs().data?.filter((book) => book.status === "failed").length ?? 0;

const waited = new Set<string>();

/** どの画面にいても、書き出しが終わったら一度だけ伝える。 */
export function useEpubFinished(): void {
  const client = useQueryClient();
  const books = useServerEpubs().data;
  useEffect(() => {
    for (const book of books ?? []) {
      if (pending(book)) { waited.add(book.requestId); continue; }
      if (!waited.delete(book.requestId)) continue;
      if (book.status === "ready") showNotice("EPUBを書き出しました", false, { label: "ダウンロード", run: () => void downloadEpub(client, book) });
      else if (book.status === "failed") showNotice("EPUBを書き出せませんでした");
    }
  }, [books, client]);
}
