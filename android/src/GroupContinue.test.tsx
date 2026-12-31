// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const check = vi.hoisted(() => ({ data: { allowed: true, checking: false, sources: ["pixiv"], last: null as object | null }, ask: vi.fn(() => Promise.resolve()) }));
vi.mock("./useSaveRequests", () => ({ useUpdateCheck: () => ({ shelf: {}, data: check.data, ask: check.ask }) }));
vi.mock("./localReading", () => ({ cachedShelf: () => [], localReadingTime: () => 0 }));
import { CheckTargetButton, GroupContinue } from "./GroupContinue";
import type { PcGroupReading, PcWork } from "./pcApi";

const work = { id: "w4", title: "第四話" } as PcWork;
const reading = (finished: number, readAt: number | null): PcGroupReading => ({ total: 12, finished, next: { work, position: 4, readAt } });
let cleanup = () => {};
function show(node: React.ReactNode): HTMLElement {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(node));
  cleanup = () => { act(() => root.unmount()); host.remove(); };
  return host;
}
afterEach(() => { cleanup(); check.data = { allowed: true, checking: false, sources: ["pixiv"], last: null }; check.ask.mockClear(); });

it.each([[reading(3, 1), "続きを読む"], [reading(3, null), "次を読む"], [reading(0, null), "最初から読む"]] as const)("names the way in by how far the series was read", (value, label) => {
  const onRead = vi.fn();
  const host = show(<GroupContinue reading={value} unit="話" onRead={onRead} />);
  const button = host.querySelector("button")!;
  expect(button.textContent).toBe(label);
  act(() => button.click());
  expect(onRead).toHaveBeenCalledWith(work);
});

it("offers nothing to read once everything has been read", () => {
  const host = show(<GroupContinue reading={{ total: 12, finished: 12, next: null }} unit="話" onRead={() => {}} />);
  expect(host.textContent).toContain("読了 12 / 12話");
  expect(host.querySelector("button")).toBeNull();
});

it("asks for new works of this one target", async () => {
  const host = show(<CheckTargetButton kind="author" source="pixiv" sourceKey="8001" name="みなと" />);
  await act(async () => { host.querySelector("button")!.click(); });
  expect(check.ask).toHaveBeenCalledWith("pc_start_update_check", { newWorksOnly: true, target: { kind: "author", source: "pixiv", sourceKey: "8001" } });
});

it("waits while the server is checking, and stays away from devices that may not ask", () => {
  check.data.checking = true;
  expect(show(<CheckTargetButton kind="author" source="pixiv" sourceKey="1" name="x" />).querySelector("button")!.disabled).toBe(true);
  cleanup();
  check.data = { ...check.data, allowed: false };
  expect(show(<CheckTargetButton kind="author" source="pixiv" sourceKey="1" name="x" />).querySelector("button")).toBeNull();
});
