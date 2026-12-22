import type { ReactNode } from "react";

/**
 * 本文の行内記法を、読書画面と同じ姿でプレビューに描く。
 *
 * 編集画面が扱うのは記法のままの文字列なので、プレビューには
 * `[[rb:漢字>かんじ]]` や `[jump:3]` がそのまま並んでいた。読書画面では
 * ルビとリンクになるものが、**仕上がりを確かめるための画面にだけ**
 * 素の記法で出ていた。ここが揃っていないと、プレビューは仕上がりを
 * 示していない。
 *
 * 開き方（規則）は Rust の `expand_pixiv_inline_notation` と同じ。あちらは
 * エスケープ済みの HTML を扱うので `&gt;`、こちらは編集中の生の文字列なので
 * `>` を見る。太字と斜体は、ルビ・傍点・リンクと、もう一段の装飾を囲める。
 */
const NOTATION = /\[\[emphasismark:([^\][\n]+?)\s*>\s*([^\][\n]+?)\]\]|\[\[rb:([^\]>]+?)\s*>\s*([^\]]+?)\]\]|\[\[jumpuri:([^\]>]+?)\s*>\s*((?:https?:\/\/[^\]\s]+?|pixiv:\/\/(?:novels|illusts)\/\d+))\]\]|\[jump:(\d+)\]|\[([bi]):((?:[^\][\n]|\[\[[^\][\n]+\]\]|\[[bi]:(?:[^\][\n]|\[\[[^\][\n]+\]\])+\])+)\]/g;

export function renderNotation(text: string): ReactNode {
  if (!text) return text;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  for (const match of text.matchAll(NOTATION)) {
    if (match.index > cursor) nodes.push(text.slice(cursor, match.index));
    const [, emphasisBase, emphasisMark, kanji, kana, linkLabel, url, page, style, styled] = match;
    if (emphasisBase !== undefined && emphasisMark !== undefined && emphasisBase.trim() && [...emphasisMark.trim()].length === 1) {
      const mark = emphasisMark.trim();
      nodes.push(<span key={key += 1} className="pixiv-emphasis"><ruby>{emphasisBase.trim()}<rt>{mark.repeat([...emphasisBase.trim()].length)}</rt></ruby></span>);
    } else if (emphasisBase !== undefined) {
      nodes.push(match[0]);
    } else if (kanji !== undefined && kana !== undefined) {
      nodes.push(<ruby key={key += 1}>{kanji}<rt>{kana}</rt></ruby>);
    } else if (linkLabel !== undefined && url !== undefined) {
      // プレビューでは飛ばない。押せる形にすると、確かめるつもりの一押しで
      // 画面が変わってしまう。宛先は見えるようにしておく。
      nodes.push(<span key={key += 1} className="editor-preview-notation-link" title={url}>{linkLabel}</span>);
    } else if (page !== undefined) {
      nodes.push(<span key={key += 1} className="editor-preview-notation-jump">{page}ページへ</span>);
    } else if (styled !== undefined) {
      const Style = style === "b" ? "b" : "i";
      nodes.push(<Style key={key += 1}>{renderNotation(styled)}</Style>);
    }
    cursor = match.index + match[0].length;
  }
  if (!nodes.length) return text;
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

/** 行ごとに分けて、行の終わりに `<br />` を置く。 */
export function renderNotationLines(text: string | null | undefined): ReactNode {
  const lines = (text ?? "").split("\n");
  return lines.map((line, index) => (
    <span key={index}>{renderNotation(line)}{index < lines.length - 1 && <br />}</span>
  ));
}
