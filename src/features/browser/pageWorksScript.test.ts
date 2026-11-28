import { expect, it } from "vitest";
import script from "../../../src-tauri/src/auth/page_works.js?raw";

const read = new Function("document", `return (${script});`) as
  (doc: Document) => { href: string; title: string; author: string }[];

it("別のホストや数字で始まる不正な ID が正しい作品リンクを隠さない", () => {
  const page = document.implementation.createHTMLDocument();
  page.body.innerHTML = `
    <a href="https://example.invalid/novels/123">外部リンク</a>
    <a href="https://www.pixiv.net/novels/123extra">不正なリンク</a>
    <article>
      <a href="https://www.pixiv.net/novels/123?mode=cover">小説</a>
      <a href="https://www.pixiv.net/novels/123#top">小説の題名</a>
      <a href="https://www.pixiv.net/users/9">作者</a>
    </article>`;

  expect(read(page)).toContainEqual({
    href: "https://www.pixiv.net/novels/123?mode=cover",
    title: "小説の題名",
    author: "作者",
  });
});
