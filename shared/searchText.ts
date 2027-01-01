/**
 * 画面の中で名前を探すときの、文字のそろえ方。大文字と小文字、全角と半角を同じと見る。
 * 探す語と探される文の両方を通す。画面ごとに決めると、同じ語が見つかる所と見つからない所ができる。
 */
export function foldText(text: string): string {
  return text.trim().normalize("NFKC").toLocaleLowerCase("ja-JP");
}

/** 除く語（`-語`）。題の副題を囲む印（`-副題-`）は除く語ではない。サーバーの読み方（`settle_exclusion_marks`）と同じ。 */
const EXCLUDED = /^[-－−](?!.*[-－−]$).+/u;
/** 本文の検索に語を残さない絞り込みの書き方。サーバーの `parse_query` と同じ。 */
const CONDITION = /^(?:tags?|author|creator|series(?:_key|_id)?|source|id|source_?id|url):/iu;

function terms(text: string): string[] {
  return text.match(/(?:"[^"]*"?|[^\s"])+/gu) ?? [];
}

/** 関連度を付けられる検索か。除く語や絞り込みの書き方だけなら、一覧を絞るだけで順位は付かない。 */
export function ranksByRelevance(text: string): boolean {
  return terms(text).some((term) => !EXCLUDED.test(term) && !CONDITION.test(term));
}

/** 名前の一覧を、除く語も効かせて照らす。打ったとおりの字を含む名前は、いつも残す。 */
export function matchesNames(query: string, ...names: Array<string | null | undefined>): boolean {
  const text = foldText(names.filter(Boolean).join(" "));
  if (text.includes(foldText(query))) return true;
  const words = foldText(query).split(/\s+/u);
  const excluded = words.filter((word) => EXCLUDED.test(word)).map((word) => word.slice(1));
  return excluded.length > 0
    && text.includes(words.filter((word) => !EXCLUDED.test(word)).join(" "))
    && !excluded.some((word) => text.includes(word));
}

/** 探せる字が一つも無い検索語か。索引は字と数だけを覚え、記号と絵文字は捨てる。 */
export function unsearchable(text: string): boolean {
  return text.trim() !== "" && !/[\p{L}\p{N}]/u.test(text);
}
