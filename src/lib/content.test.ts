import { describe, expect, it } from "vitest";
import { prepareDocumentHtml, summaryText } from "./content";

describe("document content helpers", () => {
  it("hydrates local images and removes executable markup", () => {
    const html = prepareDocumentHtml(
      '<p onclick="evil()">本文</p><img data-local-path="C:/book/image.jpg"><script>evil()</script>',
      (path) => path ? `asset://${path}` : null,
    );
    expect(html).toContain('src="asset://C:/book/image.jpg"');
    expect(html).toContain('loading="lazy"');
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("script");
  });

  it("strips markup that could cover the app or survive re-parsing", () => {
    const html = prepareDocumentHtml(
      [
        '<p style="position:fixed;inset:0;z-index:9999">覆い</p>',
        "<svg><style><img src=x onerror=evil()></style></svg>",
        '<img src="javascript:evil()">',
        '<img src="https://i.pximg.net/a.jpg" srcset="javascript:evil()">',
        '<a href="javascript:evil()">わな</a>',
        '<base href="https://evil.example/">',
      ].join(""),
      () => null,
    );
    expect(html).not.toContain("position:fixed");
    expect(html).not.toContain("style=");
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("srcset");
    expect(html).not.toContain("<base");
    expect(html).not.toContain("https://i.pximg.net/a.jpg");
  });

  it("strips direct image URLs supplied by a saved work", () => {
    const html = prepareDocumentHtml(
      '<img src="https://tracker.example/read?id=private"><img data-local-path="C:/book/cover.png" src="https://tracker.example/fallback"><video src="https://tracker.example/video"><source src="https://tracker.example/source"></video><audio src="https://tracker.example/audio"></audio>',
      (path) => path === "C:/book/cover.png" ? "asset://localhost/cover.png" : null,
    );
    expect(html).not.toContain("tracker.example");
    expect(html).not.toContain("C:/book/cover.png");
    expect(html).toContain('src="asset://localhost/cover.png"');
  });

  it("does not leave unvalidated navigation on image-map areas or delegated link attributes", () => {
    const html = prepareDocumentHtml(
      '<map name="map"><area href="javascript:evil()" shape="rect" coords="0,0,100,100"></map>'
        + '<a href="https://example.com/safe" data-content-href="https://tracker.example/override">続き</a>'
        + '<a data-content-href="https://tracker.example/hidden">本文</a>',
      () => null,
    );
    const document = new DOMParser().parseFromString(html, "text/html");
    expect(document.querySelector("area")?.hasAttribute("href")).toBe(false);
    expect(document.querySelector("a[href]")?.getAttribute("href")).toBe("https://example.com/safe");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data-content-href");
    expect(html).not.toContain("tracker.example");
  });

  it("keeps app-local audio and video without loading external media", () => {
    const html = prepareDocumentHtml(
      '<audio controls src="asset://localhost/song.mp3"></audio><video controls data-local-path="C:/book/clip.mp4"></video><source src="https://tracker.example/read"><track src="data:text/vtt,WEBVTT">',
      (path) => path === "C:/book/clip.mp4" ? "http://asset.localhost/clip.mp4" : null,
    );
    expect(html).toContain('src="asset://localhost/song.mp3"');
    expect(html).toContain('src="http://asset.localhost/clip.mp4"');
    expect(html).not.toContain("tracker.example");
    expect(html).toContain('src="data:text/vtt,WEBVTT"');
  });

  it("turns stored html excerpts into readable compact text", () => {
    expect(summaryText("一行目<br />二行目 <b>強調</b> &amp; 続き")).toBe("一行目\n二行目 強調 & 続き");
    expect(summaryText("&amp;lt;b&amp;gt;")).toBe("&lt;b&gt;");
    expect(summaryText("前編&#44; 後編&#x2661; &#0;")).toBe("前編, 後編♡ &#0;");
  });

  it("作者の書いたページの移動は、受け持つ画面でだけ残す", () => {
    const html = '<a href="#" class="jump-link" data-page="3">3ページへ</a>';
    expect(prepareDocumentHtml(html, () => null, { pageJumps: true })).toContain('data-page="3"');
    expect(prepareDocumentHtml(html, () => null)).toBe("3ページへ");
  });

  it("受け取ったページの本文を途中で切らずに整える", () => {
    const longPage = `${"あ".repeat(8000)}<br>${"い".repeat(8000)}<br>`;
    const continuousPage = "前半<!-- newpage -->後半";
    expect(prepareDocumentHtml(longPage, () => null)).toBe(longPage);
    expect(prepareDocumentHtml(continuousPage, () => null)).toBe(continuousPage);
  });

  it("turns standalone document URLs into safe cards", () => {
    const html = prepareDocumentHtml('<a href="https://sugar4022.fanbox.cc/posts/1">https://sugar4022.fanbox.cc/posts/1</a>', () => null);
    expect(html).toContain("novel-link-card--fanbox");
    expect(html).toContain("link-card-brand");
    expect(html).not.toContain("🔗");
  });

  it("keeps pixiv's own app links followable instead of stripping them", () => {
    // pixiv は説明文をこの形で書く。どのブラウザーもこの scheme を受け付けないので、
    // 以前はアドレスが消えて anchor だけが残り、押しても何も起きない下線付きの青い文字になった。
    const html = prepareDocumentHtml('<a href="pixiv://novels/90000004">novel/90000004</a>', () => null, { inlineLinks: true });
    expect(html).toContain('href="https://www.pixiv.net/novel/show.php?id=90000004"');
    expect(html).toContain("novel/90000004");
  });

  it("stops looking like a link when there is nowhere left to go", () => {
    const html = prepareDocumentHtml('<a href="javascript:alert(1)">押しても何も起きない</a>', () => null);
    expect(html).not.toContain("<a");
    expect(html).toContain("押しても何も起きない");
  });

  it("sets a caption as text rather than as a stack of cards", () => {
    // 説明文の大半はリンク (シリーズ・前の話・作者のほかのアカウント) で、カードにすると
    // 説明文自体より背が高くなった。
    const caption = '<a href="https://www.pixiv.net/novel/series/10848521">https://www.pixiv.net/novel/series/10848521</a>';
    expect(prepareDocumentHtml(caption, () => null, { inlineLinks: true })).not.toContain("novel-link-card");
    expect(prepareDocumentHtml(caption, () => null, { inlineLinks: true })).toContain("novel-inline-link");
    // 作品の本文は今もカードになる。埋め込みはこの形だった。
    expect(prepareDocumentHtml(caption, () => null)).toContain("novel-link-card");
  });
});

describe("bare URLs while reading", () => {
  const read = (html: string) => prepareDocumentHtml(html, () => null, { linkifyBareUrls: true });

  it("leaves a written-out address as text unless reading", () => {
    // URL をリンクにするかは作者の選択で、詳細画面は作者が書いたとおりに見せる。
    const html = prepareDocumentHtml("<p>続きは https://example.com/next です</p>", () => null);
    expect(html).not.toContain("<a");
  });

  it("makes a followable link out of one written mid-sentence", () => {
    const html = read("<p>続きは https://example.com/next です</p>");
    expect(html).toContain('href="https://example.com/next"');
    expect(html).toContain("続きは");
    expect(html).toContain("です");
  });

  it("keeps Japanese sentence punctuation out of the address", () => {
    expect(read("<p>詳細は https://example.com/a。</p>")).toContain('href="https://example.com/a"');
    expect(read("<p>（https://example.com/b）</p>")).toContain('href="https://example.com/b"');
    expect(read("<p>ここ https://example.com/c、そして</p>")).toContain('href="https://example.com/c"');
  });

  it("becomes a card when the address stands alone, as an embed would", () => {
    const html = read("<p>https://example.com/only</p>");
    expect(html).toContain("novel-link-card");
  });

  it("does not touch an address that is already a link", () => {
    const html = read('<p><a href="https://example.com/x">見る</a></p>');
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain("見る");
  });

  it("leaves quoted code alone", () => {
    const html = read("<pre>curl https://example.com/api</pre>");
    expect(html).not.toContain("<a");
  });

  it("never creates a link out of a dangerous scheme", () => {
    const html = read("<p>javascript:alert(1) data:text/html,x file:///etc/passwd</p>");
    expect(html).not.toContain("<a");
  });

  it("handles several addresses in one paragraph", () => {
    const html = read("<p>A https://example.com/1 と B https://example.com/2 です</p>");
    expect(html.match(/<a /g)).toHaveLength(2);
  });
});

describe("link card marks", () => {
  const read = (html: string) => prepareDocumentHtml(html, () => null, { linkifyBareUrls: true });

  it("uses each service's own mark, not a generic arrow", () => {
    // 作品内の pixiv のリンクは代替の矢印になり、作者ページの同じリンクには pixiv の印が
    // 付いていた。
    const pixiv = read("<p>https://www.pixiv.net/novel/show.php?id=1</p>");
    expect(pixiv).toContain("brand-word-glyph--pixiv");
    expect(pixiv).toContain('data-provider="pixiv"');

    const fanbox = read("<p>https://creator.fanbox.cc/posts/1</p>");
    expect(fanbox).toContain("brand-word-glyph");
    expect(fanbox).toContain('data-provider="fanbox"');
  });

  it("colours the mark from the one service definition", () => {
    const pixiv = read("<p>https://www.pixiv.net/novel/show.php?id=1</p>");
    expect(pixiv.toLowerCase()).toContain("#0096fa");
    const fanbox = read("<p>https://creator.fanbox.cc/posts/1</p>");
    expect(fanbox.toLowerCase()).toContain("#f2c624");
  });

  it("falls back to an arrow only for a service it does not know", () => {
    const other = read("<p>https://example.com/thing</p>");
    expect(other).toContain('data-provider="web"');
    expect(other).not.toContain("brand-word-glyph--pixiv");
  });
});
