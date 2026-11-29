// 取得元（pixiv・FANBOX）の名前・色・印。デスクトップと携帯で同じものを見せる。

/**
 * A service's mark, described as data rather than as markup.
 *
 * The same mark has to be drawn by React on the author and save screens and by
 * plain DOM inside saved documents, where a link card is built by hand. Two
 * hand-written copies is how pixiv ended up as its own glyph in one place and a
 * generic arrow in the other.
 */
export type BrandGlyph =
  | { kind: "path"; d: string }
  | { kind: "word"; text: string; wide?: boolean };

export const BRAND_GLYPHS: Record<string, BrandGlyph> = {
  pixiv: { kind: "path", d: "M5.2 14.7V3.3h4.3c2.7 0 4.5 1.7 4.5 4.2s-1.8 4.2-4.5 4.2H7.8v3H5.2Zm2.6-5.3h1.5c1.3 0 2.1-.7 2.1-1.9s-.8-1.9-2.1-1.9H7.8v3.8Z" },
  fanbox: { kind: "word", text: "F", wide: true },
};

interface ProviderBrand {
  label: string;
  color: string;
  softColor: string;
  markInkColor: string;
  chart: { legendColor: string; barBackground: string };
}

const pixivColor = "#0096FA";

/** 取得元の名前と基準色、印とグラフの配色。 */
export const PROVIDER_BRANDS: Record<string, ProviderBrand> = {
  pixiv: {
    label: "pixiv",
    color: pixivColor,
    softColor: "#E8F5FF",
    markInkColor: "#0074BD",
    chart: { legendColor: pixivColor, barBackground: "linear-gradient(180deg, #38adff, #0087e0)" },
  },
  fanbox: {
    label: "FANBOX",
    color: "#F2C624",
    softColor: "#FFF8D9",
    markInkColor: "#7A5D00",
    chart: { legendColor: "#d1a900", barBackground: "linear-gradient(180deg, #f3cf42, #c99d00)" },
  },
};

/** 起動時に文書のルートへ取得元ごとの CSS 変数を設定する。 */
export function applyProviderBrandColors(root: HTMLElement): void {
  for (const [id, brand] of Object.entries(PROVIDER_BRANDS)) {
    root.style.setProperty(`--provider-${id}-color`, brand.color);
    root.style.setProperty(`--provider-${id}-mark-background`, brand.softColor);
    root.style.setProperty(`--provider-${id}-mark-ink`, brand.markInkColor);
    root.style.setProperty(`--provider-${id}-chart-bar`, brand.chart.barBackground);
  }
}

/** 画面に出す取得元の名前。知らない取得元は記録のまま、空なら「その他」。 */
export function providerLabel(id: string): string {
  return PROVIDER_BRANDS[id.toLowerCase()]?.label ?? (id || "その他");
}
