import { describe, expect, it } from "vitest";
import { dayTime, errorMessage, formatBytes, formatClock, formatDate, formatDateNumeric, formatDateTime, formatDayHeading, formatFreshness, parseDate } from "./format";

it("1 バイト未満と非有限値を 0 B と表示する", () => {
  for (const bytes of [0.5, Number.MIN_VALUE, 0, -1, Number.NaN, Infinity]) {
    expect(formatBytes(bytes)).toBe("0 B");
  }
  expect(formatBytes(1)).toBe("1 B");
  expect(formatBytes(1024)).toBe("1 KB");
});

it("interprets SQLite timestamps as UTC and date-only values as local dates", () => {
  expect(parseDate("2026-10-07 10:32:14").toISOString()).toBe("2026-10-07T10:32:14.000Z");
  const calendarDate = parseDate("2026-10-07");
  expect([calendarDate.getFullYear(), calendarDate.getMonth() + 1, calendarDate.getDate()]).toEqual([2026, 10, 7]);
});

it("日付は置く場所ごとに一つの形にする", () => {
  const at = new Date(2026, 11, 1, 2, 5);
  expect(formatDateNumeric(at)).toBe("2026/12/01");
  expect(formatDate(at)).toBe("2026年12月1日");
  expect(formatDateTime(at)).toBe("2026年12月1日 2:05");
  expect(formatDayHeading(at)).toBe("2026年12月1日（火）");
  expect(formatClock(at)).toBe("2:05");
  for (const format of [formatDateNumeric, formatDate, formatDateTime, dayTime]) {
    expect(format(null)).toBe("—");
    expect(format("きのう")).toBe("きのう");
  }
});

it("アプリがした事の時刻は、近い日を言葉にし、今年のうちは年を省く", () => {
  const now = new Date(2026, 10, 5, 21, 0);
  expect(dayTime(new Date(2026, 10, 5, 3, 12), now)).toBe("今日 3:12");
  expect(dayTime(new Date(2026, 10, 4, 23, 5).getTime(), now)).toBe("昨日 23:05");
  expect(dayTime(new Date(2026, 10, 6, 6, 0), now)).toBe("明日 6:00");
  expect(dayTime(new Date(2026, 8, 1, 3, 0), now)).toBe("9月1日 3:00");
  expect(dayTime(new Date(2025, 8, 1, 3, 0), now)).toBe("2025年9月1日 3:00");
});

describe("formatFreshness", () => {
  const now = new Date("2026-08-22T12:00:00+09:00");

  it("reads recent checks as elapsed time, not as a calendar date", () => {
    expect(formatFreshness("2026-08-22T11:59:30+09:00", now)).toBe("たった今");
    expect(formatFreshness("2026-08-22T11:30:00+09:00", now)).toBe("30分前");
    expect(formatFreshness("2026-08-22T09:00:00+09:00", now)).toBe("3時間前");
    expect(formatFreshness("2026-08-20T12:00:00+09:00", now)).toBe("2日前");
  });

  // 「183日前」は読み解く手間がかかる。遠くなったら絶対日付のほうが早い。
  it("falls back to a calendar date once the relative form stops helping", () => {
    expect(formatFreshness("2026-07-23T12:00:00+09:00", now)).toBe("30日前");
    expect(formatFreshness("2026-07-22T12:00:00+09:00", now)).toContain("2026");
  });

  // 確認したことが無い相手に「たった今」と言わない。
  it("says nothing rather than something wrong when there is no timestamp", () => {
    expect(formatFreshness(null, now)).toBe("—");
    expect(formatFreshness(undefined, now)).toBe("—");
    expect(formatFreshness("", now)).toBe("—");
  });

  // 時計のずれで未来になった値を「これから」と読ませない。
  it("treats a future timestamp as clock skew", () => {
    expect(formatFreshness("2026-08-22T13:00:00+09:00", now)).toBe("たった今");
  });

  it("returns an unreadable value unchanged instead of inventing one", () => {
    expect(formatFreshness("きのう", now)).toBe("きのう");
  });
});

describe("errorMessage", () => {
  it("does not expose an entire FANBOX response in a notification", () => {
    const message = errorMessage(`デシリアライズエラー: missing field, body: {"body":"${"長".repeat(1000)}"}`);
    expect(message).toBe("デシリアライズエラー: missing field");
  });

  it("extracts common structured messages and caps unknown errors", () => {
    expect(errorMessage('{"message":"接続できません"}')).toBe("接続できません");
    expect(errorMessage("x".repeat(500))).toHaveLength(280);
  });

  // エラーを言葉にする側が投げると、扱えたはずの失敗が捕まらない失敗になる。
  // JSON.stringify が undefined を返す型が、そのまま入ってくることがある。
  it("never throws on values JSON.stringify cannot describe", () => {
    for (const value of [undefined, null, () => undefined, Symbol("x")]) {
      expect(errorMessage(value)).toBe("不明なエラー");
    }
  });
});
