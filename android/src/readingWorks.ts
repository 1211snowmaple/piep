import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { defaultPcSearch, searchPcWorks, type PcWork } from "./pcApi";
import { useReadingMarks, type ReadingState } from "./readingMarks";
import { useReadingShelf } from "./recentReading";
import { connectedShelfKey } from "./shelf";
import { readingPercent } from "./workText";

export interface ReadingWork { work: PcWork; at: number; state: ReadingState }

const pageLimit = 50;

/** 探している作品がそろうまで、サーバーの読みかけ・読了の一覧を読む。 */
async function fetchWorks(finished: boolean, wanted: Set<string>): Promise<PcWork[]> {
  const found: PcWork[] = [];
  let cursor: string | null = null;
  do {
    const page = await searchPcWorks({ ...defaultPcSearch, reading: finished ? "finished" : "reading", sort: "saved:desc" }, cursor, null, null, pageLimit);
    found.push(...page.items.filter((work) => wanted.has(work.id)));
    cursor = page.nextCursor;
  } while (cursor && found.length < wanted.size);
  return found;
}

/** 読みかけ・読了の一件。作品の情報を読み込んでいる間は `work` が無い。 */
export interface ReadingEntry { id: string; work: PcWork | null; at: number; state: ReadingState }

/**
 * 読みかけ・読了の並び。どの作品を読んだかは端末にそろっているので、作品の情報が届く前から
 * 並ぶ場所と数が決まる。届いたあとに列が増えたり入れ替わったりしない。
 */
export function useReadingEntries(finished: boolean, online: boolean): ReadingEntry[] {
  const { local, missing, remote } = useReadingSources(finished, online);
  return useMemo(() => {
    const found = new Map((remote ?? []).map((work) => [work.id, work]));
    return [
      ...local.map((item): ReadingEntry => ({ id: item.work.id, work: item.work, at: item.at, state: finished ? "finished" : readingPercent(item.progress) })),
      // 読み終えて見つからない物と、つながっていない間の物は出さない。
      ...missing.filter((mark) => found.has(mark.workId) || (online && !remote)).map((mark): ReadingEntry => ({ id: mark.workId, work: found.get(mark.workId) ?? null, at: mark.readAt, state: finished ? "finished" : "reading" })),
    ].sort((a, b) => b.at - a.at);
  }, [local, missing, remote, finished, online]);
}

/**
 * 読みかけ・読了の作品。端末の記録に、ほかの端末で読んだ作品を足し、新しく読んだ順に並べる。
 * 端末にある記録だけで足りる間は通信しない。
 */
export function useReadingWorks(finished: boolean, online: boolean): ReadingWork[] {
  const entries = useReadingEntries(finished, online);
  return useMemo(() => entries.flatMap(({ work, at, state }) => work ? [{ work, at, state }] : []), [entries]);
}

function useReadingSources(finished: boolean, online: boolean) {
  const local = useReadingShelf(finished);
  const marks = useReadingMarks();
  const missing = useMemo(() => {
    const known = new Set(local.map((item) => item.work.id));
    return [...marks.values()].filter((mark) => mark.finished === finished && mark.progress === null && !known.has(mark.workId));
  }, [local, marks, finished]);
  const wanted = missing.map((mark) => mark.workId).sort();
  const { data: remote } = useQuery({
    queryKey: ["reading-works", connectedShelfKey(), finished, wanted.join()],
    queryFn: () => fetchWorks(finished, new Set(wanted)),
    enabled: online && wanted.length > 0,
    staleTime: 60_000,
    placeholderData: (old) => old,
  });
  return { local, missing, remote };
}
