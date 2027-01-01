/**
 * 画面の中で名前を探すときの、文字のそろえ方。大文字と小文字、全角と半角を同じと見る。
 * 探す語と探される文の両方を通す。画面ごとに決めると、同じ語が見つかる所と見つからない所ができる。
 */
export function foldText(text: string): string {
  return text.trim().normalize("NFKC").toLocaleLowerCase("ja-JP");
}

/** 探せる字が一つも無い検索語か。索引は字と数だけを覚え、記号と絵文字は捨てる。 */
export function unsearchable(text: string): boolean {
  return text.trim() !== "" && !/[\p{L}\p{N}]/u.test(text);
}
