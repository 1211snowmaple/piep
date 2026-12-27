import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PcConnectionSettings } from "./PcConnectionSettings";
import type { PcConnectionStatus } from "./pcApi";

const api = vi.hoisted(() => ({ pairPc: vi.fn(), getPcStatus: vi.fn(), disconnectPc: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock("./pcApi", async (original) => ({ ...await original<typeof import("./pcApi")>(), ...api }));
vi.mock("./readingSync", () => ({ readingSyncEnabled: () => false, setReadingSyncEnabled: vi.fn(), sendReading: vi.fn() }));

const blockedError = { code: "local_network", message: "止めています" };
const state = (patch: Partial<PcConnectionStatus> = {}): PcConnectionStatus => ({ paired: true, reachable: false, url: "https://example.test", deviceName: "携帯", issue: null, capabilities: [], ...patch });
const unpaired = state({ paired: false, url: null, deviceName: null });
const online = state({ reachable: true });
const stopped = state({ issue: "local_network" });
const bridge = { request: vi.fn(), openSettings: vi.fn() };
const button = (name: string) => screen.queryByRole<HTMLButtonElement>("button", { name });
const press = async (name: string) => { await act(async () => { fireEvent.click(button(name)!); }); };
const badge = () => document.querySelector(".connection-badge")?.textContent;

async function show(first: PcConnectionStatus) {
  api.getPcStatus.mockResolvedValue(first);
  const Page = () => { const [status, setStatus] = useState<PcConnectionStatus | null>(first); return <PcConnectionSettings status={status} onStatusChange={setStatus} />; };
  await act(async () => { render(<Page />); });
}
const register = async () => {
  fireEvent.change(screen.getByLabelText("登録文字列"), { target: { value: "登録文字列" } });
  await press("サーバーと接続");
};

beforeEach(() => { vi.resetAllMocks(); window.piepAndroidLocalNetwork = bridge; });
afterEach(() => { cleanup(); delete window.piepAndroidLocalNetwork; });
const answer = (granted: boolean) => bridge.request.mockImplementation(() => window.piepAndroidLocalNetworkAnswered?.(granted));

it("許可が要らない登録では、許可を求めない", async () => {
  api.pairPc.mockResolvedValue(online);
  await show(unpaired);
  await register();
  expect(badge()).toBe("接続中");
  expect(bridge.request).not.toHaveBeenCalled();
});

it("登録を端末に止められたら理由を示し、押して許可すると同じ文字列でやり直す", async () => {
  answer(true);
  api.pairPc.mockRejectedValueOnce(blockedError).mockResolvedValueOnce(online);
  await show(unpaired);
  await register();
  expect(screen.getByRole("alert").textContent).toContain("接続を止めています");
  expect(bridge.request).not.toHaveBeenCalled();
  await press("許可する");
  expect(api.pairPc.mock.calls).toEqual([["登録文字列", "piep Android"], ["登録文字列", "piep Android"]]);
  expect(badge()).toBe("接続中");
});

it("登録で断られても文字列を残し、端末の設定で許可して戻ると登録し直す", async () => {
  answer(false);
  api.pairPc.mockRejectedValue(blockedError);
  await show(unpaired);
  await register();
  await press("許可する");
  expect(api.pairPc).toHaveBeenCalledOnce();
  expect(screen.getByLabelText<HTMLTextAreaElement>("登録文字列").value).toBe("登録文字列");
  await press("端末の設定を開く");
  expect(bridge.openSettings).toHaveBeenCalledOnce();
  api.pairPc.mockResolvedValue(online);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(badge()).toBe("接続中");
});

it("登録した後に止められたら、押したときだけ許可を求めて確かめ直す", async () => {
  answer(true);
  await show(stopped);
  expect(bridge.request).not.toHaveBeenCalled();
  api.getPcStatus.mockResolvedValue(online);
  await press("許可する");
  expect(badge()).toBe("接続中");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("断られたら端末の設定へ案内し、許可して戻ると確かめ直す", async () => {
  answer(false);
  await show(stopped);
  await press("許可する");
  expect(button("許可する")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("付近のデバイス");
  await press("端末の設定を開く");
  expect(bridge.openSettings).toHaveBeenCalledOnce();
  api.getPcStatus.mockResolvedValue(online);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(badge()).toBe("接続中");
});
