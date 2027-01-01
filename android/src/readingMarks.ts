import { useSyncExternalStore } from "react";
import { loadReadingMarks, readingScope, shelfChangedEvent, type ReadingMark, type WorkIdentity } from "./localReading";
import { sameReadingScope } from "./pcApi";
import { readingSyncChangedEvent } from "./readingSync";
import { readingPercent } from "./workText";

/**
 * どのカードも同じ記録から「読みかけ」「読了」の印を出すための置き場。
 * 一覧ごとに渡すと、渡し忘れた一覧で読みかけの作品が「読む」に見える。
 */
let marks = new Map<string, ReadingMark>();
let marksScope: ReturnType<typeof readingScope> = null;
let latest = 0;
const listeners = new Set<() => void>();

function refresh(): void {
  const request = ++latest;
  const scope = readingScope();
  // 別の棚の印を、読み込みが済むまで残さない。
  if (!sameReadingScope(scope, marksScope)) {
    marks = new Map();
    marksScope = scope;
    listeners.forEach((listener) => listener());
  }
  void loadReadingMarks().then((rows) => {
    if (!rows || request !== latest) return;
    marks = new Map(rows.map((row) => [row.workId, row]));
    listeners.forEach((listener) => listener());
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener(shelfChangedEvent, refresh);
    window.addEventListener(readingSyncChangedEvent, refresh);
    refresh();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    window.removeEventListener(shelfChangedEvent, refresh);
    window.removeEventListener(readingSyncChangedEvent, refresh);
  };
}

/** 読みかけは割合（%）、読み終えていれば "finished"。本文が替わった読みかけは、続きの位置が無いので出さない。 */
export function useReadingMark(work: WorkIdentity): number | "finished" | undefined {
  return useSyncExternalStore(subscribe, () => {
    const mark = marks.get(work.id);
    if (!mark || !sameReadingScope(work.readingScope, marksScope)) return undefined;
    if (mark.finished) return "finished";
    return mark.snapshotId === work.snapshotId && mark.editId === work.editId ? readingPercent(mark.progress) : undefined;
  });
}
