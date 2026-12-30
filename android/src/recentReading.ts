import { useEffect, useRef, useState } from "react";
import { cachedShelf, clearLocalReading, flushLocalReading, isLocalReadingLoaded, loadLocalReading, loadShelf, localReadingKey, readingScope, shelfChangedEvent, type RecentWork, type WorkIdentity } from "./localReading";
import type { PcWork } from "./pcApi";
import { currentView, readingSyncChangedEvent, recordReading, sendReading } from "./readingSync";
import { connectedShelf } from "./shelf";

export type { RecentWork } from "./localReading";

/**
 * 読みかけから外す。端末の位置を頭へ戻し、同期していればほかの端末でも外れる
 * （棚は、頭の位置で読み終えていない記録を、読みかけを消したこととして受け取る）。
 */
export async function forgetReading(works: PcWork[]): Promise<void> {
  for (const work of works) {
    await recordReading({ scope: work.readingScope, work: work.id, view: currentView(work), page: 0, position: 0, finished: false });
    clearLocalReading(work);
  }
  await flushLocalReading();
  void sendReading();
}

/** 読み終えたものは棚から外す。新しく読んだ順。記録は端末の SQLite から読む。 */
export function useReadingShelf(finished = false): RecentWork[] {
  const [items, setItems] = useState<RecentWork[]>(() => cachedShelf(finished));
  const connected = connectedShelf();
  useEffect(() => {
    let alive = true;
    let latest = 0;
    let scope = readingScope();
    const update = () => {
      if (scope !== readingScope()) {
        scope = readingScope();
        setItems(cachedShelf(finished));
      }
      const request = ++latest;
      void loadShelf(finished).then((next) => { if (alive && request === latest) setItems(next); });
    };
    update();
    window.addEventListener(shelfChangedEvent, update);
    window.addEventListener(readingSyncChangedEvent, update);
    return () => {
      alive = false;
      window.removeEventListener(shelfChangedEvent, update);
      window.removeEventListener(readingSyncChangedEvent, update);
    };
  }, [connected, finished]);
  return items;
}

/**
 * 開く作品の端末の記録を読み込み、そろったかを返す。そろうまで画面を出さないので、
 * 「続きから読む」や開く位置が後から変わらない。履歴から戻ったときも同じ。
 */
export function useLocalReadingsReady(works: (WorkIdentity | null | undefined)[]): boolean {
  const [, setLoaded] = useState(0);
  const present = works.filter((work): work is WorkIdentity => Boolean(work));
  const key = present.map(localReadingKey).join("|");
  // 配列は描くたびに作り直されるので、読み込みは作品の顔ぶれ（key）が変わったときだけ始める。
  const latest = useRef(present);
  latest.current = present;
  useEffect(() => {
    let alive = true;
    for (const work of latest.current) {
      if (!isLocalReadingLoaded(work)) void loadLocalReading(work).then(() => { if (alive) setLoaded((count) => count + 1); });
    }
    return () => { alive = false; };
  }, [key]);
  return present.every(isLocalReadingLoaded);
}
