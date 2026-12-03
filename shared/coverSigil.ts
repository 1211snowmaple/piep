// 表紙のない作品の印。作者の作品を同じ色でそろえ、模様は作品の識別子から決める。

const HUE_STEPS = 12;
// 色相をずらして純赤と純緑を避ける。
const HUE_OFFSET = 12;

/**
 * 日本語の作者名を単純な乗算と加算でハッシュすると、似た色に偏った。
 * 色相の偏りを抑えるため、32 ビットの FNV-1a を使う。
 */
function fnv1a(seed: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** 彩度と明度は CSS でそろえる。 */
export function authorHue(seed: string): number {
  return (fnv1a(seed) % HUE_STEPS) * (360 / HUE_STEPS) + HUE_OFFSET;
}

/** 模様を形として見分けやすくするため、左半分の配置を右側に反転して写す。 */
export function sigilCells(seed: string): boolean[] {
  const bits = fnv1a(`${seed}:sigil`);
  const cells: boolean[] = [];
  for (let row = 0; row < 5; row += 1) {
    for (let column = 0; column < 5; column += 1) {
      const mirrored = column > 2 ? 4 - column : column;
      cells.push(((bits >> (row * 3 + mirrored)) & 1) === 1);
    }
  }
  // 模様が空になる値でも、中央に一つ印を出す。
  if (!cells.some(Boolean)) cells[12] = true;
  return cells;
}

/** 長い題名を途中で切らずに載せるため、文字を小さくする。 */
export function titleScale(title: string): "lg" | "md" | "sm" {
  if (title.length <= 12) return "lg";
  if (title.length <= 24) return "md";
  return "sm";
}

export function coverSigil(work: { source: string; sourceId: string; authorName: string; personName?: string | null }) {
  return {
    hue: authorHue(work.personName || work.authorName || work.source),
    cells: sigilCells(`${work.source}:${work.sourceId}`),
  };
}
