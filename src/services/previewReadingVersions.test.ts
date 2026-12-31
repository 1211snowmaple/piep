import { afterEach, beforeEach, expect, it } from "vitest";
import { initializeIpc } from "./ipc";
import { shelfContent, shelfOutline, shelfRevisionSnapshot, shelfWork } from "./shelfApi";

beforeEach(() => initializeIpc(false));
afterEach(() => initializeIpc(true));

it("プレビューの作品詳細から版を選ぶと、読書と改稿比較にその版の本文が出る", async () => {
  const work = "101";
  const { versions } = await shelfWork(work);
  expect(versions.map(({ version }) => version)).toEqual([3, 2, 1]);
  const [latest, revised, original] = versions;
  const current = await shelfContent(work, null, 0);
  expect(await shelfContent(work, latest.snapshot, 0)).toEqual(current);
  expect(current.html).toContain("雨音が止んだのは");
  expect((await shelfContent(work, revised.snapshot, 0)).html).toContain("雨はまだ窓を打っていた");
  expect((await shelfContent(work, original.snapshot, 0)).html).toContain("机には青い傘");
  expect(await shelfOutline(work, original.snapshot)).toEqual([{ page: 0, index: 0, title: "雨の図書室" }]);
  expect((await shelfRevisionSnapshot(work, original.snapshot)).text).toContain("机には青い傘");
  await expect(shelfContent(work, "別のライブラリの版", 0)).rejects.toThrow("保存した版が見つかりません");
});
