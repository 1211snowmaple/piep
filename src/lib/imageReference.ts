/** 挿絵のリンクと、本文の指定を直すための案内を返す。 */
export function imageReferenceInfo(reference: string): { url?: string; issue?: string } {
  const match = /^\[pixivimage:(id=)?([0-9]+)(?:-([0-9]+))?\]$/.exec(reference);
  if (!match) return {};
  const [, invalidPrefix, id, pageText] = match;
  const page = pageText === undefined ? undefined : BigInt(pageText);
  let issue: string | undefined;
  if (invalidPrefix) {
    issue = "取得元の本文で画像の指定方法が誤っています。";
  } else if (page === 0n) {
    issue = "取得元の本文が0ページ目を指定しています。画像のページは1から始まります。";
  } else if (page !== undefined && page > 18446744073709551615n) {
    issue = "取得元の本文の画像ページの指定が大きすぎます。";
  }
  return {
    url: `https://www.pixiv.net/artworks/${id}`,
    issue,
  };
}
