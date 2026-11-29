// piep のドキュメントサイト。
//
// 読む人で三つに分ける。使う人（guide/）、次に手を入れる人（policy/）、境界を
// 触る人（reference/）。以前は「人が書いたもの／機械が生成したもの」で分けて
// いたが、その分類には使う人の居場所が無く、使い方の説明がサイトの外（README）
// へ出てしまっていた。
//
// Rust の rustdoc だけは HTML なので public/backend/ に置き、VitePress からは
// 外部リンクとして参照する。TypeDoc は読む人がいなかったので外した。
//
// この設定は docs-tools/site/ にあり、文書は assemble-site.mjs が docs/ から
// ここへ運ぶ。VitePress は docs-tools/node_modules から読める。
import { readdirSync } from "node:fs";
import { posix, resolve } from "node:path";
import { defineConfig } from "vitepress";

const sidebar = [
  {
    text: "使う",
    items: [
      { text: "piep でできること", link: "/guide/01-what-it-does" },
      { text: "はじめる", link: "/guide/02-getting-started" },
      { text: "画面ごとの説明", link: "/guide/03-screens" },
      { text: "データの置き場所とバックアップ", link: "/guide/04-your-data" },
      { text: "サーバー（β）", link: "/guide/05-server" },
    ],
  },
  {
    text: "つくり（方針）",
    collapsed: false,
    items: [
      { text: "piepとは何か", link: "/policy/01-what-piep-is" },
      { text: "設計原則", link: "/policy/02-principles" },
      { text: "アーキテクチャ", link: "/policy/03-architecture" },
      { text: "データの持ち方", link: "/policy/04-data" },
      { text: "画面の方針", link: "/policy/05-frontend" },
      { text: "Rust側の方針", link: "/policy/06-backend" },
      { text: "取得の方針", link: "/policy/07-acquisition" },
      { text: "EPUBの方針", link: "/policy/08-epub" },
      { text: "品質の担保", link: "/policy/09-quality" },
      { text: "ドキュメントの作り", link: "/policy/10-documentation" },
      { text: "AI補助の方針", link: "/policy/11-assist" },
      { text: "サーバーの方針", link: "/policy/12-server" },
      { text: "設定と詳細設定", link: "/policy/13-settings" },
    ],
  },
  {
    text: "契約（自動生成）",
    items: [
      { text: "IPC コマンド契約", link: "/reference/ipc" },
      { text: "イベント契約", link: "/reference/events" },
      { text: "スキーマ", link: "/reference/schema" },
      { text: "Rust API (rustdoc)", link: "/backend/piep_lib/index.html", target: "_blank" },
    ],
  },
  {
    // 未実装の設計。実装したら消し、残るものは方針書へ移す。
    text: "これから（未実装）",
    collapsed: true,
    items: [
      { text: "まとまりの発見", link: "/plan/collection-discovery" },
      { text: "サーバーの続き", link: "/plan/server-mode" },
      { text: "サーバーの管理画面の続き", link: "/plan/server-admin" },
      { text: "添付の中の本文の続き", link: "/plan/pdf-reading" },
    ],
  },
];

// サイドバーは見出しの言い回しを選ぶために手で書く。代わりに、使う・方針・これからの
// 文書を足したり消したりしてサイドバーを直し忘れたら、組み立てを止める。
for (const dir of ["guide", "policy", "plan"]) {
  const files = readdirSync(resolve(import.meta.dirname, "..", dir))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `/${dir}/${name.slice(0, -3)}`)
    .sort();
  const listed = sidebar
    .flatMap((group) => group.items.map((item) => item.link))
    .filter((link) => link.startsWith(`/${dir}/`))
    .sort();
  if (JSON.stringify(files) !== JSON.stringify(listed)) {
    throw new Error(`サイドバーの ${dir}/ が文書と合わない。文書: ${files.join(", ")} / サイドバー: ${listed.join(", ")}`);
  }
}

const REPOSITORY_FILES = "https://github.com/1211snowmaple/piep/blob/main/";

/**
 * 文書の外（リポジトリのソースや携帯の文書）を指す相対リンクを、GitHub の同じファイルへ向ける。
 * GitHub で読むときはそのまま開け、サイトでは行き先が無いので、ここで書き換える。
 */
function linkOutsideDocsToRepository(md) {
  md.core.ruler.push("piep-repository-links", (state) => {
    const page = state.env.relativePath;
    if (!page) return;
    for (const block of state.tokens) {
      for (const token of block.children ?? []) {
        if (token.type !== "link_open") continue;
        const href = token.attrGet("href");
        if (!href || /^[a-z][a-z0-9+.-]*:|^#|^\//i.test(href)) continue;
        const [path, hash] = href.split("#");
        const target = posix.normalize(posix.join("docs", posix.dirname(page), path));
        if (target.startsWith("docs/") || target.startsWith("../")) continue;
        token.attrSet("href", REPOSITORY_FILES + target + (hash ? `#${hash}` : ""));
      }
    }
  });
}

export default defineConfig({
  title: "piep",
  description: "pixiv と FANBOX の作品を手元に残して読むためのデスクトップアプリ",
  lang: "ja-JP",
  // GitHub Pages のプロジェクトサイト (https://1211snowmaple.github.io/piep/)。
  base: "/piep/",
  cleanUrls: true,
  // リンク切れで組み立てを止める。契約の文書（reference/）は検査の段が先に作る。
  // rustdoc（backend/）は main のサイトを組むときだけ作るので、そこだけは見ない。
  ignoreDeadLinks: [/^\/backend\//],

  themeConfig: {
    // アプリのヘッダーと同じ印を出す。assemble-site.mjs が public/ へ運ぶ。
    logo: "/piep-icon.svg",
    search: { provider: "local" },
    nav: [
      { text: "使う", link: "/guide/01-what-it-does" },
      { text: "つくり", link: "/policy/01-what-piep-is" },
      { text: "契約", link: "/reference/ipc" },
      { text: "リリース", link: "https://github.com/1211snowmaple/piep/releases" },
    ],
    sidebar,
    socialLinks: [{ icon: "github", link: "https://github.com/1211snowmaple/piep" }],
    outline: { level: [2, 3], label: "このページの内容" },
    docFooter: { prev: "前へ", next: "次へ" },
    darkModeSwitchLabel: "外観",
    returnToTopLabel: "先頭へ",
    lastUpdated: { text: "最終更新" },
  },

  markdown: {
    // 生成した Markdown には型の表記として `{` が現れる。Vue の展開と解釈
    // されないよう、コードとして扱われない波括弧をそのまま出す。
    config: (md) => {
      md.options.html = true;
      linkOutsideDocsToRepository(md);
    },
  },

  vite: {
    // 生成物が無い状態でも起動できるようにする。
    server: { fs: { allow: [".."] } },
    // PostCSS の設定を上へ探しに行かせない。
    //
    // テーマに CSS を置いた瞬間、Vite は設定ファイルを上位ディレクトリへ
    // 探しに行き、リポジトリ直下の `postcss.config.cjs` を拾う。あれは
    // アプリ用で `postcss-preset-mantine` を要求するが、docs-tools は
    // アプリの依存を持たない。手元では root の node_modules があるので
    // 通ってしまい、**綺麗な checkout でだけ落ちる**という形になる。
    // 空の設定を渡せば探索そのものが起きない。
    css: { postcss: {} },
  },
});
