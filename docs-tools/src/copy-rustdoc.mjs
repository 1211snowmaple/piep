// cargo doc の出力を VitePress の public/ へ運ぶ。
//
// rustdoc は HTML を吐く。VitePress の Markdown には混ぜられないので、
// public/backend/ に丸ごと置いて静的資産として配る。相対リンクも検索も
// rustdoc が生成したまま動く。

import { execFileSync } from "node:child_process";
import { cp, rm, mkdir, stat } from "node:fs/promises";
import { resolve, dirname } from "node:path";

const here = import.meta.dirname;
// 組み立ての置き場は cargo に聞く。自前の実行役は CARGO_TARGET_DIR で外に置くので、
// workspace の既定と実行役のどちらにも同じ方法で対応する。
const manifest = resolve(here, "..", "..", "src-tauri", "Cargo.toml");
const metadata = JSON.parse(
  execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps", "--manifest-path", manifest], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }),
);
const from = resolve(metadata.target_directory, "doc");
const to = resolve(here, "..", "site", "public", "backend");

try {
  await stat(from);
} catch {
  console.error(`${from} が無い。先に "npm run rustdoc" を実行すること。`);
  process.exit(1);
}

// 前回分を消してから入れる。消さないと、削除した項目の頁が残り続ける。
await rm(to, { recursive: true, force: true });
await mkdir(dirname(to), { recursive: true });
await cp(from, to, { recursive: true });

console.log(`Rust のドキュメントを ${to} へ複製した`);
