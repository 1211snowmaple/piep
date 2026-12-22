import { beforeEach, expect, it } from "vitest";
import { readingScopeFor } from "./lastReadingScope";
import type { PcConnectionStatus } from "./pcApi";

const scope = { libraryId: "library", subjectId: "reader" };
const status = (over: Partial<PcConnectionStatus>) => ({ paired: true, reachable: false, url: "https://shelf.example", deviceName: null, issue: "offline", capabilities: [], ...over }) as PcConnectionStatus;

beforeEach(() => localStorage.clear());

it("圏外では同じ接続先で最後に読んでいた棚を使う", () => {
  expect(readingScopeFor(status({}), null)).toBeNull();
  expect(readingScopeFor(status({ reachable: true, issue: null }), scope)).toEqual(scope);
  expect(readingScopeFor(status({}), null)).toEqual(scope);
  expect(readingScopeFor(status({ url: "https://other.example" }), null)).toBeNull();
});

it("接続の解除・許可の取り消し・棚の無い接続では出さない", () => {
  readingScopeFor(status({ reachable: true, issue: null }), scope);
  expect(readingScopeFor(null, null)).toBeNull();
  expect(readingScopeFor(status({ paired: false, url: null, issue: null }), null)).toBeNull();
  expect(readingScopeFor(status({ issue: "revoked" }), null)).toBeNull();
  expect(readingScopeFor(status({ reachable: true, issue: "no_library" }), null)).toBeNull();
});
