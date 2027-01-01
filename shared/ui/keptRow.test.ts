import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { findListPlace, listPlaceAt, listPlaceTop, readListPlace, useKeptRow } from "./keptRow";

/** 見出し 200px の下に、高さ 100px の行が並ぶ一覧。 */
const rows = (count: number, height = 100) => Array.from({ length: count }, (_, index) => ({ index, start: 200 + index * height, size: height }));

afterEach(() => { cleanup(); vi.useRealTimers(); });

it("見えている先頭の項目を読み、大半が隠れた行は次の行と数える", () => {
  expect(listPlaceAt(rows(20), 1, 400, 100)).toBeNull();
  expect(listPlaceAt([], 1, 400, 300)).toBeNull();
  expect(listPlaceAt(rows(20), 1, 400, 1_230)).toEqual({ item: 10, into: 30, width: 400 });
  expect(listPlaceAt(rows(20), 3, 1_200, 1_280)).toEqual({ item: 33, into: -20, width: 1_200 });
  expect(listPlaceTop(rows(20), 2, { item: 11, into: 0, width: 400 })).toBe(700);
  expect(listPlaceTop(rows(2), 1, { item: 11, into: 0, width: 400 })).toBeNull();
});

it("列の数が変わっても見ていた項目に留まり、元の向きへ戻すと元の所に出る", () => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  const scroller = document.createElement("div");
  const view = renderHook(({ columns, height = 100 }: { columns: number; height?: number }) => useKeptRow(scroller, { current: null }, { measurementsCache: rows(Math.ceil(60 / Math.max(1, columns)), height) }, Math.max(1, columns), columns && columns * 400 + height - 100), { initialProps: { columns: 0 } as { columns: number; height?: number } });
  view.rerender({ columns: 1 });
  scroller.scrollTop = 4_800;
  act(() => { scroller.dispatchEvent(new Event("scroll")); });
  const place = readListPlace(scroller)!;
  expect(place.item).toBe(46);
  // 幅が同じなら、px のまま使わせる。
  expect(findListPlace(scroller, place)).toBeNull();

  view.rerender({ columns: 3 });
  act(() => { vi.advanceTimersByTime(200); scroller.dispatchEvent(new Event("scroll")); });
  expect(scroller.scrollTop).toBe(1_700);
  expect(findListPlace(scroller, place)).toBe(1_700);
  view.rerender({ columns: 1 });
  act(() => { vi.advanceTimersByTime(200); });
  expect(scroller.scrollTop).toBe(4_800);
  // 列の数が同じでも、幅が変われば行の高さが変わる。
  view.rerender({ columns: 1, height: 150 });
  act(() => { vi.advanceTimersByTime(200); });
  expect(scroller.scrollTop).toBe(7_100);

  // 利用者が動かしたら、そこで手を離す。
  view.rerender({ columns: 3 });
  act(() => { window.dispatchEvent(new Event("touchstart")); });
  scroller.scrollTop = 900;
  act(() => { vi.advanceTimersByTime(200); });
  expect(scroller.scrollTop).toBe(900);
  view.unmount();
  expect(readListPlace(scroller)).toBeNull();
});

it("一覧の幅が上限に達して枠だけが広がっても、見ている所を覚え続ける", () => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  const scroller = document.createElement("div");
  const list = document.createElement("div");
  let listWidth = 1_200;
  let frame = 1_300;
  Object.defineProperty(list, "clientWidth", { get: () => listWidth });
  Object.defineProperty(scroller, "clientWidth", { get: () => frame });
  // 一覧の上端は、見出し 200px の下。
  list.getBoundingClientRect = () => new DOMRect(0, 200 - scroller.scrollTop, listWidth, 6_000);
  const view = renderHook(({ columns }) => useKeptRow(scroller, { current: list }, { measurementsCache: rows(Math.ceil(60 / columns)) }, columns, columns * 400), { initialProps: { columns: 3 } });
  frame = 1_900;
  scroller.scrollTop = 1_200;
  act(() => { scroller.dispatchEvent(new Event("scroll")); });
  listWidth = 400;
  // 並び直す前に、ブラウザーが位置を詰めても覚え直さない。
  act(() => { scroller.dispatchEvent(new Event("scroll")); });
  view.rerender({ columns: 1 });
  act(() => { vi.advanceTimersByTime(200); });
  expect(scroller.scrollTop).toBe(3_200);
});

it("現れた直後に幅が決まり直しても、前の画面に残っていた位置へ引き戻さない", () => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  const scroller = document.createElement("div");
  // 前の画面の位置。
  scroller.scrollTop = 1_500;
  const view = renderHook(({ columns }) => useKeptRow(scroller, { current: null }, { measurementsCache: rows(Math.ceil(60 / columns)) }, columns, columns * 400), { initialProps: { columns: 3 } });
  view.rerender({ columns: 2 });
  // 履歴が戻した位置。
  scroller.scrollTop = 2_700;
  act(() => { vi.advanceTimersByTime(200); });
  expect(scroller.scrollTop).toBe(2_700);
  // 戻した位置は、送らなくても次に幅が変わるときの基準になる。
  view.rerender({ columns: 1 });
  act(() => { vi.advanceTimersByTime(200); });
  expect(scroller.scrollTop).toBe(5_200);
});
