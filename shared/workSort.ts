/** 棚の `coalesce(published_at,saved_at)` と同じ優先順で、日時をミリ秒の鍵にする。 */
export function publishedSortTime(publishedAt: string | null, savedAt: string): number {
  const published = Date.parse(publishedAt ?? "");
  return Number.isNaN(published) ? Date.parse(savedAt) : published;
}

type Dates = { savedAt: string; sourceCreatedAt: string | null };
type SortValue = number | string;
type SortKey = readonly [value: SortValue, workId: string];

const asciiLower = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

function seriesNumber(value: number): string {
  const sign = value < 0 ? "-" : "";
  return sign + String(Math.abs(value)).padStart(20 - sign.length, "0");
}

/** 棚の WorkSort::expression と同じ鍵。シリーズの位置は保存版に含まれる最小値を渡す。 */
export const shelfWorkSortKeys = {
  saved: ({ savedAt }: Pick<Dates, "savedAt">) => Date.parse(savedAt),
  published: ({ sourceCreatedAt, savedAt }: Dates) => publishedSortTime(sourceCreatedAt, savedAt),
  updated: ({ sourceUpdatedAt, sourceCreatedAt, savedAt }: Dates & { sourceUpdatedAt: string | null }) => {
    const updated = Date.parse(sourceUpdatedAt ?? "");
    return Number.isNaN(updated) ? publishedSortTime(sourceCreatedAt, savedAt) : updated;
  },
  title: ({ title }: { title: string }) => asciiLower(title),
  author: ({ authorName }: { authorName: string }) => asciiLower(authorName),
  length: ({ textLength }: { textLength: number }) => textLength,
  size: ({ logicalSize }: { logicalSize: number }) => logicalSize,
  media: ({ assetCount }: { assetCount: number }) => assetCount,
  version: ({ currentVersion }: { currentVersion: number }) => currentVersion,
  series_order: ({ seriesPosition, sourceCreatedAt, savedAt }: Dates & { seriesPosition: number | null }) => {
    const position = seriesPosition === null ? "09223372036854775807" : seriesNumber(seriesPosition);
    return `${position}|${seriesNumber(publishedSortTime(sourceCreatedAt, savedAt))}`;
  },
};

function compareText(left: string, right: string): number {
  // SQLite の UTF-8 の順はコードポイント順。JS の大小比較は UTF-16 の符号単位順になる。
  for (let index = 0; index < Math.min(left.length, right.length);) {
    const a = left.codePointAt(index) ?? 0;
    const b = right.codePointAt(index) ?? 0;
    if (a !== b) return a - b;
    if (a === 0) {
      const encoder = new TextEncoder();
      return encoder.encode(left).length - encoder.encode(right).length;
    }
    index += a > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

/** 並べ替えの値が同じなら、棚の UUID を同じ向きで比較する。 */
export function compareShelfWorkKeys([a, leftId]: SortKey, [b, rightId]: SortKey, direction: "asc" | "desc"): number {
  const primary = typeof a === "string" && typeof b === "string" ? compareText(a, b) : Number(a) - Number(b);
  const order = primary || compareText(leftId, rightId);
  return direction === "asc" ? order : -order;
}
