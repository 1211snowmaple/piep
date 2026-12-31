import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { PointerEvent } from "react";
import { useReaderSelection } from "./readerSelection";

const root = document.createElement("main");
const press = (pointerType: string) => ({ currentTarget: root, target: root, pointerType }) as unknown as PointerEvent<HTMLElement>;

afterEach(() => { cleanup(); root.remove(); window.getSelection()?.removeAllRanges(); });

it("指では「文字を選ぶ」を押すまで選べず、本文を軽く押すと読書へ戻る", () => {
  const { result } = renderHook(useReaderSelection);
  act(() => result.current.handlers.onPointerDown(press("touch")));
  expect(result.current.enabled).toBe(false);
  expect(result.current.finish()).toBe(false);
  act(() => result.current.toggle());
  expect(result.current.enabled).toBe(true);
  expect(result.current.selecting()).toBe(true);
  act(() => { expect(result.current.finish()).toBe(true); });
  expect(result.current.enabled).toBe(false);
});

it("選んだ範囲が消えたら、選ぶのを終える", () => {
  root.textContent = "本文";
  document.body.append(root);
  const { result } = renderHook(useReaderSelection);
  act(() => result.current.handlers.onPointerDown(press("touch")));
  act(() => result.current.toggle());
  act(() => { window.getSelection()!.selectAllChildren(root); document.dispatchEvent(new Event("selectionchange")); });
  expect(result.current.on).toBe(true);
  act(() => { window.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
  expect(result.current.on).toBe(false);
});

it("マウスではいつでも選べる", () => {
  const { result } = renderHook(useReaderSelection);
  act(() => result.current.handlers.onPointerDown(press("mouse")));
  expect(result.current.enabled).toBe(true);
  expect(result.current.on).toBe(false);
});
