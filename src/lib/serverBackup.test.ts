import { expect, it } from "vitest";
import { backupState, nextBackup, type ServerBackup } from "./serverBackup";

const backup: ServerBackup = { enabled: true, time: "06:15", keep: 7, weekly: 4, running: false, lastAt: "2027-01-01T06:15:00", copies: 7, failed: false, after: null };

it("中止した日はもう作らず、次の日を予定にする", () => {
  const now = new Date("2027-01-02T07:00:00");
  expect(nextBackup(backup, now)).toEqual(new Date("2027-01-02T06:15:00"));
  expect(nextBackup({ ...backup, stoppedAt: "2027-01-02T06:15:00" }, now)).toEqual(new Date("2027-01-03T06:15:00"));
  // 予定より前に頼んだ分を中止しても、その日の予定は残る。
  expect(nextBackup({ ...backup, stoppedAt: "2027-01-02T05:00:00" }, now)).toEqual(new Date("2027-01-02T06:15:00"));
});

it("コピーの前に止めたか、後のコマンドだけを止めたかを言い分ける", () => {
  expect(backupState({ ...backup, running: true, stopping: true })).toBe("中止しています");
  expect(backupState({ ...backup, stoppedAt: "2027-01-02T06:15:00" })).toBe("前回は中止しました・7回分を保管");
  expect(backupState({ ...backup, lastAt: null, copies: 0, stoppedAt: "2027-01-02T06:15:00" })).toBe("前回は中止しました");
  expect(backupState({ ...backup, stoppedAt: backup.lastAt })).toMatch(/^前回 .+・7回分を保管。後のコマンドは中止しました$/);
});
