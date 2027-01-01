import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasUnsavedWork, installCloseGuard, registerClosingWrite, registerUnsavedGuard, unsavedWorkSaver } from "./unsavedGuard";

const nativeWindow = vi.hoisted(() => ({
  onCloseRequested: vi.fn(), destroy: vi.fn(), close: vi.fn(),
}));
vi.mock("@/services/dbApi", () => ({ isTauriRuntime: () => true }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => nativeWindow }));

let unregister: () => void;
let requestClose: (event: { preventDefault: () => void }) => Promise<void>;

beforeEach(() => {
  nativeWindow.destroy.mockReset().mockResolvedValue(undefined);
  nativeWindow.close.mockReset().mockResolvedValue(undefined);
  nativeWindow.onCloseRequested.mockReset().mockImplementation((handler) => {
    requestClose = handler;
    return Promise.resolve(vi.fn());
  });
  unregister = registerUnsavedGuard(() => true);
});
afterEach(() => unregister());

describe("native close confirmation", () => {
  it("shows one confirmation for repeated close requests and allows another after cancelling", async () => {
    let answer!: (discard: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    await installCloseGuard(confirm);
    const first = { preventDefault: vi.fn() };
    const second = { preventDefault: vi.fn() };
    const pending = requestClose(first);
    void requestClose(second);
    expect(first.preventDefault).toHaveBeenCalledOnce();
    expect(second.preventDefault).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledOnce();

    answer(false);
    await pending;
    expect(nativeWindow.destroy).not.toHaveBeenCalled();
    const retry = requestClose({ preventDefault: vi.fn() });
    expect(confirm).toHaveBeenCalledTimes(2);
    answer(true);
    await retry;
    expect(nativeWindow.destroy).toHaveBeenCalledOnce();
  });

  it("writes what is still pending before the window closes, without asking", async () => {
    unregister();
    let finish!: () => void;
    const write = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const forget = registerClosingWrite(write);
    const confirm = vi.fn();
    await installCloseGuard(confirm);
    const event = { preventDefault: vi.fn() };
    let closed = false;
    const closing = requestClose(event).then(() => { closed = true; });
    await Promise.resolve();
    expect(write).toHaveBeenCalledOnce();
    expect(closed).toBe(false);
    finish();
    await closing;
    expect(confirm).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    forget();
  });

  it("closes even if a pending write never ends", async () => {
    unregister();
    vi.useFakeTimers();
    const forget = registerClosingWrite(() => new Promise(() => undefined));
    await installCloseGuard(vi.fn());
    const closing = requestClose({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(2_000);
    await closing;
    vi.useRealTimers();
    forget();
  });

  it("keeps protecting edits if both native close methods fail and allows retrying", async () => {
    nativeWindow.destroy.mockRejectedValueOnce(new Error("destroy failed"));
    nativeWindow.close.mockRejectedValueOnce(new Error("close failed"));
    const confirm = vi.fn().mockResolvedValue(true);
    await installCloseGuard(confirm);
    await requestClose({ preventDefault: vi.fn() });

    expect(hasUnsavedWork("navigate")).toBe(true);
    expect(hasUnsavedWork("close")).toBe(true);
    await requestClose({ preventDefault: vi.fn() });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(nativeWindow.destroy).toHaveBeenCalledTimes(2);
  });
});

describe("離れる前の保存", () => {
  it("保存できない作業が混じっていれば、保存して離れる道を出さない", async () => {
    // 前もって登録した guard は保存の手立てを持たない。
    expect(unsavedWorkSaver("navigate")).toBeNull();
    unregister();
    const save = vi.fn().mockResolvedValue(true);
    const remove = registerUnsavedGuard(() => true, undefined, save);
    await expect(unsavedWorkSaver("navigate")!()).resolves.toBe(true);
    save.mockResolvedValue(false);
    await expect(unsavedWorkSaver("close")!()).resolves.toBe(false);
    remove();
    expect(unsavedWorkSaver("navigate")).toBeNull();
  });
});
