import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSystemBars } from "./systemBars";
import type { ReaderTheme } from "./readerPrefs";

const setDark = vi.fn();
let deviceDark = false;

beforeEach(() => {
  setDark.mockReset();
  vi.stubGlobal("matchMedia", () => ({ matches: deviceDark, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal("piepAndroidAppearance", { setDark });
});
afterEach(() => { vi.unstubAllGlobals(); deviceDark = false; });

it("一覧ではアプリの明暗に合わせる", () => {
  deviceDark = true;
  const { rerender } = renderHook(({ appearance }) => useSystemBars(appearance, null), { initialProps: { appearance: "auto" as "auto" | "light" } });
  expect(setDark).toHaveBeenLastCalledWith(true, "#12171f");
  rerender({ appearance: "light" });
  expect(setDark).toHaveBeenLastCalledWith(false, "#ffffff");
});

it("読む画面では本文の背景に合わせ、閉じたらアプリの明暗へ戻す", () => {
  const { rerender } = renderHook(({ theme }) => useSystemBars("dark", theme), { initialProps: { theme: "white" as ReaderTheme | null } });
  expect(setDark).toHaveBeenLastCalledWith(false, "#ffffff");
  rerender({ theme: "paper" });
  expect(setDark).toHaveBeenLastCalledWith(false, "#fffdf8");
  rerender({ theme: "night" });
  expect(setDark).toHaveBeenLastCalledWith(true, "#151a22");
  rerender({ theme: "white" });
  rerender({ theme: null });
  expect(setDark).toHaveBeenLastCalledWith(true, "#12171f");
});
