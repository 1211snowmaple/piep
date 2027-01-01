import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppUpdateNoticeChoice } from "./appUpdate";
import { NoticeSettings } from "./NoticeSettings";
import { takeOpenedNotice, useSeenNotices, type NoticeStatus } from "./notices";

let status: NoticeStatus;
let opened: string | null;
const bridge = {
  status: () => JSON.stringify(status),
  turnOn: vi.fn(), turnOff: vi.fn(), soon: vi.fn(), seen: vi.fn(), openSettings: vi.fn(),
  turnOnUpdates: vi.fn(), turnOffUpdates: vi.fn(), seenUpdate: vi.fn(),
  takeOpened: () => { const value = opened; opened = null; return value; },
};
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const toggle = (name: string) => screen.getByRole("switch", { name: new RegExp(name) });
const flip = (name: string) => fireEvent.click(toggle(name));
const isOn = (name: string) => toggle(name).getAttribute("aria-checked") === "true";
const said = () => screen.getByRole("status").textContent;
const change = (patch: Partial<NoticeStatus>) => act(() => { status = { ...status, ...patch }; window.dispatchEvent(new Event("piep-notices")); });

beforeEach(() => {
  vi.resetAllMocks();
  status = { enabled: false, allowed: true, checkedAt: 0, issue: null, updates: false };
  opened = null;
  window.piepAndroidNotices = bridge;
});
afterEach(() => { cleanup(); delete window.piepAndroidNotices; });

it("既定では受け取らず、押したときだけ入れる", () => {
  render(<NoticeSettings connected />);
  expect(isOn("サーバーからの知らせ")).toBe(false);
  flip("サーバーからの知らせ");
  expect(bridge.turnOn).toHaveBeenCalledOnce();
  change({ enabled: true });
  expect(isOn("サーバーからの知らせ")).toBe(true);
  expect(said()).toBe("サーバーに確かめています。");
  change({ checkedAt: 1_000 });
  expect(said()).toContain("最後の確認は");
  flip("サーバーからの知らせ");
  expect(bridge.turnOff).toHaveBeenCalledOnce();
});

it("端末に断られたら入らず、許可の仕方を示す", () => {
  status.allowed = false;
  render(<NoticeSettings connected />);
  expect(said()).toBe("アプリを閉じていても届きます。");
  flip("サーバーからの知らせ");
  change({});
  expect(isOn("サーバーからの知らせ")).toBe(false);
  expect(said()).toContain("通知を許可してください");
  press("端末の通知の設定");
  expect(bridge.openSettings).toHaveBeenCalledOnce();
});

it("届かない理由を、次にすることと一緒に書く", () => {
  status.enabled = true;
  const view = render(<NoticeSettings connected={false} />);
  expect(said()).toBe("サーバーに登録すると受け取れます。");
  view.rerender(<NoticeSettings connected />);
  change({ issue: "notices_unavailable" });
  expect(said()).toContain("新しいバージョン");
  change({ issue: "local_network" });
  expect(said()).toContain("「サーバーとの接続」で許可");
  change({ issue: "offline" });
  expect(said()).toContain("次の回");
  change({ allowed: false });
  expect(said()).toContain("通知が切られています");
});

it("アプリの新しいバージョンの通知は、サーバーの知らせと別に入れる", () => {
  render(<AppUpdateNoticeChoice />);
  expect(isOn("アプリの新しいバージョン")).toBe(false);
  flip("アプリの新しいバージョン");
  expect(bridge.turnOnUpdates).toHaveBeenCalledOnce();
  expect(bridge.turnOn).not.toHaveBeenCalled();
  change({ allowed: false });
  expect(screen.getByText(/通知を許可してください/)).toBeTruthy();
  change({ allowed: true, updates: true });
  expect(isOn("アプリの新しいバージョン")).toBe(true);
  flip("アプリの新しいバージョン");
  expect(bridge.turnOffUpdates).toHaveBeenCalledOnce();
});

it("Android の外では出さない", () => {
  delete window.piepAndroidNotices;
  const { container } = render(<NoticeSettings connected />);
  expect(container.innerHTML).toBe("");
});

it("押された知らせの行き先は一度だけ受け取り、決まった画面だけに絞る", () => {
  const open = (value: unknown) => { opened = typeof value === "string" ? value : JSON.stringify(value); return takeOpenedNotice(); };
  expect(open({ page: "work", source: "pixiv", sourceId: "42" })).toEqual({ page: "work", source: "pixiv", sourceId: "42" });
  expect(takeOpenedNotice()).toBeNull();
  expect(open({ page: "saves", source: null, sourceId: null })).toEqual({ page: "saves" });
  expect(open({ page: "updates" })).toEqual({ page: "updates" });
  expect(open({ page: "appUpdate" })).toEqual({ page: "appUpdate" });
  for (const odd of [{ page: "work", source: "pixiv", sourceId: "../1" }, { page: "work", source: "x", sourceId: "1" }, { page: "未来" }, "{", "null"]) {
    expect(open(odd)).toEqual({ page: "library" });
  }
});

it("見た結果を、サーバーの時刻で伝える", () => {
  const Page = ({ at }: { at: number | null }) => { useSeenNotices("saves", at); return null; };
  const view = render(<Page at={null} />);
  view.rerender(<Page at={0} />);
  expect(bridge.seen).not.toHaveBeenCalled();
  view.rerender(<Page at={5} />);
  view.rerender(<Page at={5} />);
  expect(bridge.seen).toHaveBeenCalledExactlyOnceWith("saves", 5);
});
