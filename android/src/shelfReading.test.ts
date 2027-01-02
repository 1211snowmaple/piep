import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: api.invoke,
  isTauri: () => true,
  convertFileSrc: (path: string) => `http://pcimg.localhost/${path}`,
}));

const library = "0190a000-0000-7000-8000-000000000001";
const work = "0190a000-0000-7000-8000-000000000002";
const snapshot = "0190a000-0000-7000-8000-000000000003";
const older = "0190a000-0000-7000-8000-000000000006";

const document = { key: "k", entityId: work, view: { kind: "snapshot" as const, id: snapshot }, edited: false, pageCount: 3, sourcePageStarts: [0], totalPlainTextChars: 5, outline: [] };

function status(reachable = true) {
  return {
    url: "https://server", reachable,
    shelf: {
      scope: { libraryId: library, subjectId: "0190a000-0000-7000-8000-000000000004", syncEpoch: "0190a000-0000-7000-8000-000000000005", connectionGeneration: 1 },
      readerBundle: true,
    },
  } as never;
}

const remote = (patch: object) => ({ work, location: { viewKind: "snapshot", viewId: snapshot, page: 2, ratioPpm: 400_000 }, finished: false, mine: false, updatedAt: 2_000, generation: "3", ...patch });

beforeEach(() => {
  vi.resetModules();
  api.invoke.mockReset();
  api.invoke.mockResolvedValue(null);
  window.localStorage.clear();
});

it("位置を棚の作品と開いた版に結んで置き、同期で棚と受け渡す", async () => {
  const shelf = await import("./shelf");
  const sync = await import("./readingSync");
  shelf.adoptShelf(status());
  const reading = sync.shelfReadingFor(document);
  expect(reading).toBe(document);
  const scope = { libraryId: library, subjectId: "0190a000-0000-7000-8000-000000000004" };
  await sync.recordReading({ scope, work, view: document.view, page: 1, position: 0.25, finished: false });
  expect(api.invoke).toHaveBeenLastCalledWith("pc_reading_record", {
    scope, shelf: expect.objectContaining({ connectionGeneration: 1 }), work,
    location: { viewKind: "snapshot", viewId: snapshot, page: 1, ratioPpm: 250_000 }, finished: false,
  });
  await sync.sendReading();
  expect(api.invoke.mock.calls.map(([command]) => command)).toEqual(["pc_reading_record", "pc_reading_sync"]);
  await sync.readShelfPosition(work);
  expect(api.invoke).toHaveBeenLastCalledWith("pc_reading_get", { scope: expect.objectContaining({ libraryId: library }), work });
});

it("棚に届かないときは端末に置いて送らず、同期を切ったときは置かない", async () => {
  const shelf = await import("./shelf");
  const sync = await import("./readingSync");
  shelf.adoptShelf(status(false));
  expect(sync.shelfReadingFor(document)).toBeNull();
  const write = { scope: { libraryId: library, subjectId: work }, work, view: sync.currentView({ snapshotId: snapshot, editId: older }), page: 0, position: 0.5, finished: false };
  await sync.recordReading(write);
  await sync.sendReading();
  expect(api.invoke.mock.calls).toEqual([["pc_reading_record", {
    scope: write.scope, shelf: null, work, location: { viewKind: "edit", viewId: older, page: 0, ratioPpm: 500_000 }, finished: false,
  }]]);
  shelf.adoptShelf(status());
  sync.setReadingSyncEnabled(false);
  await sync.recordReading(write);
  expect(api.invoke).toHaveBeenCalledTimes(1);
  expect(sync.shelfReadingFor(document)).toBeNull();
});

it("棚の位置は手元より新しいほかの端末のものだけ使い、別の版の位置はページの目安にする", async () => {
  const sync = await import("./readingSync");
  expect(sync.shelfStart(remote({}), 1_000, document)).toEqual({ page: 2, ratio: 0.4, guide: false, deviceTime: 2_000 });
  // 画面の上端にあった行があれば、割合と一緒に渡す。
  const line = { mark: 12, partPpm: 250_000 };
  expect(sync.shelfStart(remote({ location: { viewKind: "snapshot", viewId: snapshot, page: 2, ratioPpm: 400_000, line } }), 1_000, document)?.line).toEqual({ mark: 12, part: 0.25 });
  expect(sync.shelfStart(remote({ location: { viewKind: "snapshot", viewId: older, page: 2, ratioPpm: 400_000, line } }), 1_000, document)).not.toHaveProperty("line");
  expect(sync.shelfLocation(document.view, 2, 0.4, { mark: 12, part: 0.25 }).line).toEqual(line);
  // 手元のほうが新しければ使わない。
  expect(sync.shelfStart(remote({}), 3_000, document)).toBeNull();
  expect(sync.shelfStart(remote({ finished: true }), 3_000, document)).toBeNull();
  // ほかで読み終えた・読書中から外した作品は、手元の途中の位置より優先して頭から。
  expect(sync.shelfStart(remote({ finished: true }), 1_000, document)).toEqual({ page: 0, ratio: 0, guide: false, deviceTime: 2_000, restart: "finished" });
  expect(sync.shelfStart(remote({ location: null }), 1_000, document)).toEqual({ page: 0, ratio: 0, guide: false, deviceTime: 2_000, restart: "cleared" });
  expect(sync.shelfStart(null, 0, document)).toBeNull();
  // この端末が書いた位置は、手元に記録が無いときだけ（入れ直したあと）。
  expect(sync.shelfStart(remote({ mine: true }), 1_000, document)).toBeNull();
  expect(sync.shelfStart(remote({ mine: true }), 0, document)?.page).toBe(2);
  // 別の版の写しで読んでいた位置は、割合を捨てて案内だけ。
  expect(sync.shelfStart(remote({ location: { viewKind: "snapshot", viewId: older, page: 1, ratioPpm: 900_000 } }), 0, document)).toEqual({ page: 1, ratio: 0, guide: true, deviceTime: 2_000 });
  expect(sync.shelfLocation(document.view, 0, 1.7).ratioPpm).toBe(1_000_000);
});
