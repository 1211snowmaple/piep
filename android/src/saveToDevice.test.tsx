import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { clearNotice, useEditNotice } from "./editNotice";
import { useSaveToDevice } from "./saveToDevice";

const api = vi.hoisted(() => ({ saveOfflineWork: vi.fn() }));
vi.mock("./pcApi", () => ({ ...api, pcErrorMessage: (error: Error) => error.message }));
const work = { id: "w1", title: "長い作品" };

afterEach(() => act(clearNotice));

it("保存中に画面を離れても、失敗を全体の知らせで伝える", async () => {
  let fail: (error: Error) => void = () => {};
  api.saveOfflineWork.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  const notice = renderHook(() => useEditNotice());
  const screen = renderHook(() => useSaveToDevice(work, undefined));
  act(() => void screen.result.current.save());
  screen.unmount();
  await act(async () => fail(new Error("届きませんでした")));
  expect(notice.result.current?.text).toBe("「長い作品」を端末に保存できませんでした。届きませんでした");
});

it("始めた画面が残っていれば、その画面だけに出す", async () => {
  api.saveOfflineWork.mockRejectedValue(new Error("届きませんでした"));
  const notice = renderHook(() => useEditNotice());
  const screen = renderHook(({ of }) => useSaveToDevice(of, undefined), { initialProps: { of: work } });
  await act(() => screen.result.current.save());
  expect(screen.result.current.problem).toBe("届きませんでした");
  expect(notice.result.current).toBeNull();
  screen.rerender({ of: { id: "w2", title: "別の作品" } });
  expect(screen.result.current.problem).toBeNull();
});
