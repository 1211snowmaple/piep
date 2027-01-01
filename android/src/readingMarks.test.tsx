import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ rows: [] as object[], invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke, isTauri: () => true, convertFileSrc: (path: string) => path }));

const scope = { libraryId: "l1", subjectId: "u1" };
const work = (id: string, patch: object = {}) => ({ readingScope: scope, id, snapshotId: "s", editId: null, ...patch });
const row = (workId: string, patch: object = {}) => ({ workId, snapshotId: "s", editId: null, progress: 0.42, finished: false, ...patch });

beforeEach(() => {
  vi.resetModules();
  api.invoke.mockReset();
  api.invoke.mockImplementation(async (command: string) => command === "reading_local_marks" ? api.rows : null);
});
afterEach(cleanup);

it("どの一覧のカードにも、端末の記録から読みかけと読了の印を出す", async () => {
  api.rows = [row("a"), row("b", { finished: true, snapshotId: "old" }), row("c", { snapshotId: "old" }), row("d", { progress: 0.001 }), row("f", { progress: null, snapshotId: "old" })];
  const { setReadingScope } = await import("./localReading");
  const { useReadingMark } = await import("./readingMarks");
  setReadingScope(scope);
  const { result } = renderHook(() => ["a", "b", "c", "d", "e", "f"].map((id) => useReadingMark(work(id))));
  await act(async () => {});
  // 本文が替わった読みかけ（c）と、頭にいるだけの作品（d）には出さない。ほかの端末で読んだ作品（f）は、割合なしで出す。
  expect(result.current).toEqual([42, "finished", undefined, undefined, undefined, "reading"]);
  expect(api.invoke.mock.calls.filter(([command]) => command === "reading_local_marks")).toHaveLength(1);
});

it("読書が進むと印を読み直し、棚を替えると前の棚の印を残さない", async () => {
  api.rows = [row("a")];
  const { setReadingScope, shelfChangedEvent } = await import("./localReading");
  const { useReadingMark } = await import("./readingMarks");
  setReadingScope(scope);
  const { result } = renderHook(() => useReadingMark(work("a")));
  await act(async () => {});
  api.rows = [row("a", { progress: 0.8 })];
  await act(async () => { window.dispatchEvent(new CustomEvent(shelfChangedEvent)); });
  expect(result.current).toBe(80);
  api.invoke.mockImplementation(() => new Promise(() => {}));
  await act(async () => { setReadingScope({ libraryId: "l2", subjectId: "u1" }); });
  expect(result.current).toBeUndefined();
});
