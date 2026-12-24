import { useEffect } from "react";
import type { ReaderTheme } from "./readerPrefs";

type Appearance = "auto" | "light" | "dark";
type SystemBarsWindow = Window & { piepAndroidAppearance?: { setDark?: (dark: boolean) => void } };

/**
 * 時計や電池などの印の明暗を、その下に見えている地の色に合わせる。
 * 読む画面の地はアプリの明暗と別に選べるので、開いている間は本文の背景で決める。
 */
export function useSystemBars(appearance: Appearance, readerTheme: ReaderTheme | null) {
  useEffect(() => {
    const deviceTheme = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      const appDark = appearance === "dark" || (appearance === "auto" && deviceTheme.matches);
      const dark = readerTheme === null ? appDark : readerTheme === "night";
      (window as SystemBarsWindow).piepAndroidAppearance?.setDark?.(dark);
    };
    sync();
    deviceTheme.addEventListener("change", sync);
    return () => deviceTheme.removeEventListener("change", sync);
  }, [appearance, readerTheme]);
}
