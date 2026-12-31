import { parseDate } from "@/lib/format";
import type { ShelfEntry } from "@/types/library";

/** 同じ作者の作品がこの数以上あれば、一枚にまとめる。 */
const GROUP_FROM = 3;
/** カードがこの数に満たない日は、前の日と合わせる。一枚だけの段が続くと、一覧が間延びする。 */
const SECTION_FROM = 4;

/** 保存した日のまとまり。ふつうは一日で、保存の少ない日は続く日と合わせる。 */
export interface RecentSection {
  /** 現地の日（`2026-12-30`）。一覧の日付の絞り込みと同じ形。一日だけなら同じ値。 */
  from: string;
  to: string;
  works: ShelfEntry[];
  /** カード一枚ぶんずつ。まとめた作者は最初の作品の位置に置く。 */
  cards: ShelfEntry[][];
  /** この期間の作品を全部持っているか。引いた分の最後の日には、続きがあるかもしれない。 */
  complete: boolean;
}

export function localDate(value: Date): string {
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

function cardsOf(works: ShelfEntry[]): ShelfEntry[][] {
  const authors = new Map<string, ShelfEntry[]>();
  for (const work of works) {
    const key = `${work.source}\0${work.authorId || work.authorName}`;
    const group = authors.get(key);
    if (group) group.push(work); else authors.set(key, [work]);
  }
  return [...authors.values()].flatMap((group) => group.length >= GROUP_FROM ? [group] : group.map((work) => [work]));
}

/** 新しい順の作品を、保存した日で分ける。`more` は、この続きが棚にあるか。 */
export function recentSections(works: ShelfEntry[], more: boolean): RecentSection[] {
  const sections: RecentSection[] = [];
  for (const work of works) {
    const date = localDate(parseDate(work.savedAt));
    const last = sections[sections.length - 1];
    if (last && (last.from === date || cardsOf(last.works).length < SECTION_FROM)) {
      last.works.push(work);
      last.from = date;
    } else {
      sections.push({ from: date, to: date, works: [work], cards: [], complete: true });
    }
  }
  return sections.map((section, index) => ({
    ...section,
    cards: cardsOf(section.works),
    complete: !more || index < sections.length - 1,
  }));
}

/** 今日・昨日は言葉で、ほかは日付だけで言う。 */
export function dayName(date: string, now: Date = new Date()): string | null {
  if (date === localDate(now)) return "今日";
  if (date === localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return "昨日";
  return null;
}
