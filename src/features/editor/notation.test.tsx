import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderNotation, renderNotationLines } from "./notation";

function html(node: React.ReactNode): string {
  return render(<div>{node}</div>).container.innerHTML;
}

describe("プレビューに描く行内記法", () => {
  it("ルビは、読書画面と同じ ruby として描く", () => {
    expect(html(renderNotation("[[rb:紫陽花>あじさい]]が咲く"))).toContain("<ruby>紫陽花<rt>あじさい</rt></ruby>");
  });

  it("傍点を文字に揃えて表示し、記号も保持する", () => {
    const output = html(renderNotation("前[[emphasismark:本文 > ﹅]]後"));
    expect(output).toContain("<ruby>本文<rt>﹅﹅</rt></ruby>");
    expect(output).not.toContain("[[emphasismark:");
  });

  it("傍点の記号が複数文字なら記法を残す", () => {
    expect(html(renderNotation("[[emphasismark:本文>二文字]]"))).toContain("[[emphasismark:");
  });

  it("太字と斜体をプレビューに描く", () => {
    expect(html(renderNotation("[b:前[[rb:漢字 > かんじ]][i:内]]後")))
      .toBe("<div><b>前<ruby>漢字<rt>かんじ</rt></ruby><i>内</i></b>後</div>");
    const output = html(renderNotation("[b:太字]と[i:斜体]"));
    expect(output).toContain("<b>太字</b>");
    expect(output).toContain("<i>斜体</i>");
  });

  it("外部リンクは宛先を保ったまま、押せない形で描く", () => {
    const output = html(renderNotation("続きは[[jumpuri:こちら>https://example.com/next]]から"));
    expect(output).toContain("こちら");
    expect(output).toContain('title="https://example.com/next"');
    // プレビューの一押しで画面が変わってしまわないよう、リンクにはしない。
    expect(output).not.toContain("<a ");
  });

  it("pixiv のアプリ内リンクもプレビューできる", () => {
    const output = html(renderNotation("[[jumpuri:続き>pixiv://novels/123]]"));
    expect(output).toContain("続き");
    expect(output).toContain('title="pixiv://novels/123"');
    expect(output).not.toContain("[[jumpuri:");
  });

  it("ページ内移動は、行き先の番号を見せる", () => {
    expect(html(renderNotation("[jump:3]"))).toContain("3ページへ");
  });

  it("記法の無い行はそのまま", () => {
    expect(renderNotation("ただの本文")).toBe("ただの本文");
  });

  it("行の終わりは改行として描く", () => {
    expect(html(renderNotationLines("一行目\n二行目"))).toContain("<br>");
  });

  it("閉じていない記法は、書いたとおりの文字として残す", () => {
    expect(html(renderNotation("[[rb:漢字"))).toContain("[[rb:漢字");
  });
});
