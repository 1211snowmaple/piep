// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const saves = vi.hoisted(() => ({ allowed: true, items: [] as object[], retry: vi.fn(() => Promise.resolve()) }));
vi.mock("./useSaveRequests", () => ({ useSaveRequests: () => ({ data: { allowed: saves.allowed, items: saves.items } }) }));
vi.mock("./saveJobs", () => ({ useSaveActions: () => ({ busy: false, retry: saves.retry }) }));
import { MissingImages, WorkHold, WorkNote } from "./WorkNotes";
import type { PcWork } from "./pcApi";

const work = { source: "pixiv", sourceId: "10", title: "題" } as PcWork;
let cleanup = () => {};
function show(node: React.ReactNode): HTMLElement {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(node));
  cleanup = () => { act(() => root.unmount()); host.remove(); };
  return host;
}
afterEach(() => { cleanup(); saves.allowed = true; saves.items = []; saves.retry.mockClear(); });

it("asks the server for the missing pictures of this work alone", async () => {
  const host = show(<MissingImages work={work} count={3} />);
  expect(host.textContent).toContain("画像 3枚が未保存です");
  await act(async () => { host.querySelector("button")!.click(); });
  expect(saves.retry).toHaveBeenCalledWith([work]);
});

it("only tells of the missing pictures when this device may not ask for saving", () => {
  saves.allowed = false;
  const host = show(<MissingImages work={work} count={1} />);
  expect(host.textContent).toContain("画像 1枚が未保存です");
  expect(host.querySelector("button")).toBeNull();
});

it("does not ask twice while the server is still fetching", () => {
  saves.items = [{ source: "pixiv", sourceId: "10", status: "saving" }];
  expect(show(<MissingImages work={work} count={1} />).querySelector("button")!.disabled).toBe(true);
});

it("says that a work gone from its source can still be read", () => {
  const host = show(<WorkHold source="pixiv" hold="unavailable" />);
  expect(host.textContent).toBe("pixivで見つかりません。保存した版は読めます");
});

it("keeps a synopsis folded until it is opened", () => {
  const host = show(<WorkNote note={{ kind: "synopsis", text: "結末", createdAt: "2026-12-30T00:00:00Z" }} />);
  expect(host.querySelector("details")!.open).toBe(false);
  expect(host.querySelector("summary")!.textContent).toContain("あらすじ");
});
