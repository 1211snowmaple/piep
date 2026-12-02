import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

/** EPUB キューの一件。作品の ID（文字列）。 */
export type EpubQueueId = string;

interface WorkspaceContextValue {
  epubQueue: EpubQueueId[];
  addToEpubQueue: (ids: EpubQueueId | EpubQueueId[]) => void;
  removeFromEpubQueue: (ids: EpubQueueId | EpubQueueId[]) => void;
  clearEpubQueue: () => void;
  isQueuedForEpub: (id: EpubQueueId) => boolean;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);
const STORAGE_KEY = "piep.epub-queue";

function isQueueId(id: unknown): id is EpubQueueId {
  return typeof id === "string" && id.trim().length > 0;
}

function readQueue(): EpubQueueId[] {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]") as unknown;
    return Array.isArray(value) ? [...new Set(value.filter(isQueueId))] : [];
  } catch {
    return [];
  }
}

// 保存領域が使えなくても、その画面では選んだ作品から書き出せるようにする。
function writeQueue(queue: EpubQueueId[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(queue));
  } catch {
    // この画面を開いている間は、メモリ上のキューを使う。
  }
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [epubQueue, setEpubQueue] = useState<EpubQueueId[]>(readQueue);
  // StrictMode は状態の更新関数を繰り返し呼ぶため、保存は表示に使う状態が決まってから行う。
  useEffect(() => { writeQueue(epubQueue); }, [epubQueue]);
  const addToEpubQueue = useCallback((input: EpubQueueId | EpubQueueId[]) => {
    const ids = Array.isArray(input) ? input : [input];
    setEpubQueue((current) => {
      const next = [...new Set([...current, ...ids])];
      return next.length === current.length ? current : next;
    });
  }, []);
  const removeFromEpubQueue = useCallback((input: EpubQueueId | EpubQueueId[]) => {
    const ids = new Set(Array.isArray(input) ? input : [input]);
    setEpubQueue((current) => {
      const next = current.filter((id) => !ids.has(id));
      return next.length === current.length ? current : next;
    });
  }, []);
  const clearEpubQueue = useCallback(() => setEpubQueue((current) => (current.length ? [] : current)), []);
  // 作品カードを描くたびにキュー全体を走査すると、キューが長いほど一覧の表示が重くなる。
  const queuedIds = useMemo(() => new Set(epubQueue), [epubQueue]);
  const value = useMemo<WorkspaceContextValue>(() => ({
    epubQueue,
    addToEpubQueue,
    removeFromEpubQueue,
    clearEpubQueue,
    isQueuedForEpub: (id) => queuedIds.has(id),
  }), [addToEpubQueue, clearEpubQueue, epubQueue, queuedIds, removeFromEpubQueue]);
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace() {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return value;
}
