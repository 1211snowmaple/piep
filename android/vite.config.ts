import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import process from "node:process";
import path from "node:path";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],
  // リポジトリの根の postcss.config.cjs はデスクトップ（Mantine）のもの。拾うと light-dark() が
  // Mantine の属性向けに書き換えられ、携帯の暗い配色が効かなくなる。
  css: { postcss: { plugins: [] } },
  // デスクトップと共通の規則は、リポジトリの根の shared/ に置いてある。
  // shared/ から読む依存も、携帯に入れたものを使う（根の node_modules はデスクトップのもの）。
  resolve: {
    alias: {
      "@shared": path.resolve(import.meta.dirname, "../shared"),
      react: path.resolve(import.meta.dirname, "node_modules/react"),
      "react-dom": path.resolve(import.meta.dirname, "node_modules/react-dom"),
      "lucide-react": path.resolve(import.meta.dirname, "node_modules/lucide-react"),
    },
  },

  // Tauri の開発向けの Vite の設定。`tauri dev` と `tauri build` でだけ効く。
  //
  // 1. Rust のエラーが Vite の表示に埋もれないようにする
  clearScreen: false,
  // 2. Tauri は固定のポートを前提にするので、使えないときは失敗させる
  server: {
    port: 1420,
    strictPort: true,
    fs: { allow: [".."] },
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. `src-tauri` は Vite の監視から外す
      ignored: ["**/src-tauri/**"],
    },
  },
}));
