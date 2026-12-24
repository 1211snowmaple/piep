import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"), "@shared": path.resolve(import.meta.dirname, "./shared"),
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
      //    Rust のビルド成果物 (target/) は監視すると Windows で
      //    ロック中の .dll を掴んで EBUSY で落ちるため一律で除外する
      ignored: ["**/src-tauri/**", "**/target/**", "**/tools/**"],
    },
  },
}));
