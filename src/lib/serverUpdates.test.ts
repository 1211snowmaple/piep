import { expect, it } from "vitest";
import { choices, HOURS } from "@shared/updatePlan";
import { checkResult, daysLabel, hoursLabel, latestCheck, nextCheck, nextLabel, planOf, type ServerUpdateCheck, type ServerUpdates, type ServerUpdateSource } from "./serverUpdates";

const check = (patch: Partial<ServerUpdateCheck> = {}): ServerUpdateCheck => ({ id: "a", source: "pixiv", newWorksOnly: true, startedAt: 1, status: "completed", processed: 40, totals: 40, saved: 0, errors: 0, held: 0, ...patch });
const source = (patch: Partial<ServerUpdateSource> = {}): ServerUpdateSource => ({ source: "pixiv", connected: true, expired: false, newWorksHours: 6, revisionDays: 7, dailySaves: 300, savedToday: 0, nextNewWorks: null, nextRevisions: null, lastNewWorks: null, lastRevisions: null, ...patch });

it("間隔を読める言葉にする", () => {
  expect([0, 6, 24, 72].map(hoursLabel)).toEqual(["確認しない", "6時間ごと", "1日1回", "3日ごと"]);
  expect([0, 1, 7].map(daysLabel)).toEqual(["確認しない", "1日1回", "7日ごと"]);
});

it("「確認しない」を先頭に置き、設定ファイルで決めた値も間に並べる", () => {
  expect(choices(HOURS, 6, hoursLabel)[0]).toEqual({ value: "0", label: "確認しない" });
  expect(choices([0, 1, 7], 5, daysLabel).map(({ value }) => value)).toEqual(["0", "1", "5", "7"]);
});

it("結果は確かめたことだけを書く", () => {
  expect(checkResult(check({ saved: 3, held: 2, errors: 1 }))).toBe("3作品を保存・保留 2件・失敗 1件");
  expect(checkResult(check())).toBe("新作なし");
  expect(checkResult(check({ newWorksOnly: false, status: "running", processed: 5 }))).toBe("改稿を確認しています（5 / 40件）");
  expect(checkResult(check({ status: null }))).toBe("監視対象がありません");
  expect(checkResult(check({ status: "paused", saved: 1 }))).toBe("1作品を保存・途中で止まりました。残りは次に確認します");
});

it("動いている確認を先に、無ければ新しいほうを選ぶ", () => {
  const older = check({ startedAt: 1, status: "running" });
  const newer = check({ startedAt: 2, newWorksOnly: false });
  expect(latestCheck(source({ lastNewWorks: older, lastRevisions: newer }))).toBe(older);
  expect(latestCheck(source({ lastNewWorks: { ...older, status: "completed" }, lastRevisions: newer }))).toBe(newer);
  expect(latestCheck(source())).toBeNull();
});

it("次に始めるころを書く", () => {
  const now = new Date(2026, 11, 31, 10).getTime();
  expect(nextLabel(null, now)).toBeNull();
  expect(nextLabel(now, now)).toBe("まもなく始めます");
  expect(nextLabel(new Date(2026, 11, 31, 18).getTime(), now)).toBe("次回 今日 18:00ごろ");
  expect(nextLabel(new Date(2027, 0, 1, 3).getTime(), now)).toBe("次回 明日 3:00ごろ");
  expect(nextCheck(source({ nextNewWorks: 5, nextRevisions: 3 }))).toBe(3);
  expect(nextCheck(source({ nextRevisions: 3 }))).toBe(3);
});

it("届いた様子から、送り返す設定だけを取り出す", () => {
  const updates: ServerUpdates = { available: true, enabled: true, time: "03:00", checking: false, sources: [source(), source({ source: "fanbox", newWorksHours: 24 })] };
  expect(planOf(updates)).toEqual({
    enabled: true, time: "03:00",
    pixiv: { newWorksHours: 6, revisionDays: 7, dailySaves: 300 },
    fanbox: { newWorksHours: 24, revisionDays: 7, dailySaves: 300 },
  });
});
