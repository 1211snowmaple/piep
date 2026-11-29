// インストーラーに出す絵を、ロゴから起こす。
//
// Tauri のひな型のままだと、NSIS は**汎用の絵**を出す。アイコンは
// 作ってあるのに、入れるときの画面にはどこにも出てこない。ここで作るのは
// 次の2枚で、寸法は NSIS が決めている。
//
//   nsis-header.bmp    150x57    2ページ目以降の右上に出る帯
//   nsis-sidebar.bmp   164x314   最初と最後のページの左側
//
// SVG をそのまま貼って Chromium で撮る。文字を画像に焼くのではなく、
// **アウトライン化済みのロゴをそのまま拡大縮小する**ので、どの寸法でも
// 線の太さの比が崩れない。撮ったあと BMP へ変換する（NSIS は
// BMP しか受け付けない）。
//
// 語標（`piep_lockup.svg`）だけを使う。しるしはその中に入っているので、
// 別に並べると同じ絵が二つ出る。
//
//   node tools/installer-art/render.mjs

import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..", "..");
const outDir = resolve(repo, "src-tauri", "installer");
const lockup = readFileSync(resolve(repo, "piep_lockup.svg"), "utf8");

/** アプリの色。`docs/policy/05-frontend.md` の決めごとと同じもの。 */
const INK = "#0E151D";
const PAPER = "#FFFFFF";
const BLUE = "#0096FA";

/** SVG の宣言部を落として、そのまま埋め込める形にする。 */
function inline(svg, width) {
  return svg
    .replace(/<\?xml[^>]*\?>/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\swidth="[^"]*"/, ` width="${width}"`)
    .replace(/\sheight="[^"]*"/, "")
    .trim();
}

// This value is inserted into a double-quoted HTML style attribute.
const FONT = `'Yu Gothic UI', 'Meiryo', system-ui, sans-serif`;

const pages = [
  {
    name: "nsis-sidebar",
    width: 164,
    height: 314,
    // 縦長の板。地は濃い墨で、しるしと語標を上寄せに置く。下に一行だけ。
    body: `
      <div style="width:164px;height:314px;background:${INK};position:relative;overflow:hidden">
        <div style="position:absolute;left:-44px;bottom:-74px;width:224px;height:224px;
                    border-radius:50%;background:${BLUE};opacity:.12"></div>
        <div style="position:absolute;inset:0;display:flex;align-items:center;
                    justify-content:center;padding:0 20px 44px">
          ${inline(lockup, 124)}
        </div>
        <div style="position:absolute;left:0;right:0;bottom:20px;text-align:center;
                    font-family:${FONT};font-size:11px;font-weight:600;line-height:1.55;
                    color:#F4F7FA;letter-spacing:.02em">
          自分のPCに、<br>丸ごと残して読む
        </div>
      </div>`,
  },
  {
    name: "nsis-header",
    width: 150,
    height: 57,
    // 右上の小さな帯。地は紙のままにして、語標だけを置く。
    body: `
      <div style="width:150px;height:57px;background:${PAPER};
                  display:flex;align-items:center;justify-content:flex-end;padding-right:12px">
        ${inline(lockup, 96)}
      </div>`,
  },
];

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
mkdirSync(outDir, { recursive: true });
const written = [];
for (const spec of pages) {
  await page.setViewportSize({ width: spec.width, height: spec.height });
  await page.setContent(
    `<!doctype html><meta charset="utf-8">
     <style>html,body{margin:0;padding:0}</style>
     ${spec.body}`,
    { waitUntil: "load" },
  );
  if (spec.name === "nsis-sidebar") {
    const footer = await page.locator("body > div > div:last-child").evaluate((element) => {
      const style = getComputedStyle(element);
      return { color: style.color, fontSize: style.fontSize };
    });
    if (footer.color !== "rgb(244, 247, 250)" || footer.fontSize !== "11px") {
      throw new Error(`NSIS sidebar tagline style was not applied: ${JSON.stringify(footer)}`);
    }
  }
  const png = resolve(outDir, `${spec.name}.png`);
  mkdirSync(dirname(png), { recursive: true });
  await page.screenshot({ path: png, clip: { x: 0, y: 0, width: spec.width, height: spec.height } });
  written.push({ png, name: spec.name, width: spec.width, height: spec.height });
}
await browser.close();

writeFileSync(resolve(outDir, "rendered.json"), `${JSON.stringify(written, null, 2)}\n`);
for (const item of written) {
  console.log(`${item.name}  ${item.width}x${item.height}  ->  ${item.png}`);
}
console.log("PNG を書き出した。BMP への変換は tools/installer-art/to-bmp.ps1 が行う。");
