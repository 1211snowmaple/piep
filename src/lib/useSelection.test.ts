import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useSelection } from "@/lib/useSelection";

const keyOf = (item: string) => item;
const list = ["a", "b", "c", "d", "e"];

describe("複数選択", () => {
  it("Shift で、直前に選んだ所から今の所までを選ぶ。逆向きでも同じ", () => {
    const { result } = renderHook(() => useSelection(list, keyOf));
    act(() => result.current.toggle("d", true));
    act(() => result.current.toggle("b", true, true));
    expect([...result.current.keys].sort()).toEqual(["b", "c", "d"]);
    act(() => result.current.toggle("c", false, true));
    expect([...result.current.keys]).toEqual(["d"]);
  });

  it("起点が無い・一覧から消えたときは、押した一件だけを選ぶ", () => {
    const { result, rerender } = renderHook(({ items }) => useSelection(items, keyOf), { initialProps: { items: list } });
    act(() => result.current.toggle("c", true, true));
    expect([...result.current.keys]).toEqual(["c"]);
    rerender({ items: ["x", "y", "z"] });
    act(() => result.current.toggle("z", true, true));
    expect([...result.current.keys]).toEqual(["c", "z"]);
  });

  it("すべて解除した後の Shift は、前の起点を使わない", () => {
    const { result } = renderHook(() => useSelection(list, keyOf));
    act(() => result.current.toggle("a", true));
    act(() => result.current.clear());
    act(() => result.current.toggle("d", true, true));
    expect([...result.current.keys]).toEqual(["d"]);
  });

  it("表示中をすべて選ぶ・外すとき、ほかのページで選んだ物は残す", () => {
    const { result, rerender } = renderHook(({ items }) => useSelection(items, keyOf), { initialProps: { items: list } });
    act(() => result.current.toggle("a", true));
    rerender({ items: ["x", "y"] });
    act(() => result.current.toggleVisible());
    expect([...result.current.keys]).toEqual(["a", "x", "y"]);
    act(() => result.current.toggleVisible());
    expect([...result.current.keys]).toEqual(["a"]);
  });

  it("選択の受け口は、一覧が伸びても同じ関数のまま", () => {
    const { result, rerender } = renderHook(({ items }) => useSelection(items, keyOf), { initialProps: { items: list } });
    const before = result.current.toggle;
    rerender({ items: [...list, "f"] });
    expect(result.current.toggle).toBe(before);
  });
});
