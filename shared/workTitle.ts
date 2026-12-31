// 続き物の題の見せ方。カード・リスト・話の行で同じ分け方をする。

// 話数と読める物。年・人・時などが続く数字と、語の中の漢数字は話数ではない。
const EPISODE = /第\s*[0-9０-９一二三四五六七八九十百零〇]+|その\s*[0-9０-９一二三四五六七八九十]+|[（(【［[〈《＜<]\s*[0-9０-９一二三四五六七八九十上中下前後]+\s*[）)】］\]〉》＞>]|[0-9０-９]+(?![0-9０-９]|\s*(?:年|月|日|歳|才|人|円|万|時|分|秒|％|%|cm|周))|[①-⑳]|[前中後]編|[一二三四五六七八九十百]+\s*[話章回幕巻]|[上中下]巻|番外編|完結編|最終[話回章]|プロローグ|エピローグ|序章|終章|幕間/;
// シリーズ名の直後がここから始まるときだけ、語の切れ目とみなす。
const BOUNDARY = /^(?:[\s　:：・･,，、。.．!！?？…‥―—–\-－~～〜|｜/／「『（(【［[〈《＜<#＃♯♡♥☆★_＿+＋&＆×]|その\s*[0-9０-９一二三四五六七八九十]|第\s*[0-9０-９一二三四五六七八九十]|[0-9０-９①-⑳]|[前中後]編|[上中下]巻|番外編|完結編|最終|プロローグ|エピローグ|序章|終章|幕間)/;

export interface SplitTitle {
  /** 題の上に出すシリーズ名。分けないときは空。 */
  lead: string;
  /** 太字で出す題。分けたときは、シリーズ名に続く部分。 */
  rest: string;
}

/**
 * 題がシリーズ名で始まり、続きが話数を含むときだけ、頭のシリーズ名と続きに分ける。
 *
 * 続き物が並ぶ棚で全部の題が同じ字から始まると、どの話かは行の途中まで読まないと
 * 分からない。副題だけ・語の途中・短すぎる続きは、分けると意味が変わるので分けない。
 */
export function splitSeriesTitle(title: string, series: string | null | undefined): SplitTitle {
  const whole = { lead: "", rest: title };
  if (!series || title === series || !title.startsWith(series)) return whole;
  const following = title.slice(series.length);
  const rest = following.replace(/^[\s　:：]+/, "").trim();
  if ([...rest].length < 3 || !BOUNDARY.test(following) || !EPISODE.test(rest)) return whole;
  return { lead: series, rest };
}
