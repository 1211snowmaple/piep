import { BRAND_GLYPHS, PROVIDER_BRANDS, type BrandGlyph as Glyph } from "./providers";

/**
 * アプリが印を添えるサービスをすべて、1 つの一覧にする。
 *
 * 以前は 2 つあった。作品の保存元は上の provider、プロフィールで見つかるリンクは
 * ここの別の表。pixiv と FANBOX は両方にあり、FANBOX は色が違って、同じサービスが
 * 画面によって 2 つの顔を持っていた。すでに provider のものは、名前・色・図をその
 * 定義から取り、provider でないサービスだけをここに書く。デスクトップ版と携帯で使う。
 */
const LINK_ONLY_BRANDS = [
  { hosts: ["x.com", "twitter.com"], label: "X", color: "light-dark(#111111, #e6e9ee)", glyph: "X" },
  { hosts: ["skeb.jp"], label: "Skeb", color: "#30b596", glyph: "Sk" },
  { hosts: ["peing.net"], label: "peing.net", color: "#6b7684", glyph: "Pe" },
  { hosts: ["marshmallow-qa.com"], label: "マシュマロ", color: "#f06292", glyph: "M" },
  { hosts: ["booth.pm"], label: "BOOTH", color: "#fc4d50", glyph: "B" },
  { hosts: ["ci-en.net", "ci-en.dlsite.com"], label: "Ci-en", color: "#e8a13a", glyph: "Ci" },
  { hosts: ["youtube.com", "youtu.be"], label: "YouTube", color: "#ff0033", glyph: "Yt" },
  { hosts: ["misskey.io"], label: "Misskey", color: "#86b300", glyph: "Mi" },
  { hosts: ["pawoo.net"], label: "pawoo", color: "#2b90d9", glyph: "Pw" },
  { hosts: ["bsky.app"], label: "Bluesky", color: "#0a7aff", glyph: "Bs" },
  { hosts: ["note.com"], label: "note", color: "#41c9b4", glyph: "n" },
  { hosts: ["privatter.net"], label: "Privatter", color: "#5c9ee7", glyph: "Pv" },
  { hosts: ["odaibako.net"], label: "お題箱", color: "#7f9cc0", glyph: "Od" },
  { hosts: ["amazon.co.jp", "amazon.jp"], label: "ほしいものリスト", color: "#ff9900", glyph: "Az" },
] as const;

/** provider を先にし、保存できるサービスは 1 つの顔を保つ。 */
const PROVIDER_BRAND_HOSTS: Record<string, string[]> = {
  pixiv: ["pixiv.net"],
  fanbox: ["fanbox.cc"],
};

interface BrandMarkDefinition {
  label: string;
  color: string;
  /** アプリが保存できるサービスのときに入る。 */
  provider: string | null;
  /** 描く印。どの相手にも必ずある（知らない相手は「↗」）。 */
  brandGlyph: Glyph;
}

function matchesHost(host: string, candidates: readonly string[]): boolean {
  return candidates.some((candidate) => host === candidate || host.endsWith(`.${candidate}`));
}

export function externalBrand(url: string): BrandMarkDefinition {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return { label: "Web", color: "#68707a", provider: null, brandGlyph: { kind: "word", text: "↗" } };
  }
  for (const [id, hosts] of Object.entries(PROVIDER_BRAND_HOSTS)) {
    if (!matchesHost(host, hosts)) continue;
    // 定義は 1 つ。保存画面と同じ名前と色。
    const { label, color } = PROVIDER_BRANDS[id];
    return { label, color, provider: id, brandGlyph: BRAND_GLYPHS[id] };
  }
  const brand = LINK_ONLY_BRANDS.find((candidate) => matchesHost(host, candidate.hosts));
  return brand
    ? { label: brand.label, color: brand.color, provider: null, brandGlyph: { kind: "word", text: brand.glyph } }
    : { label: host, color: "#68707a", provider: null, brandGlyph: { kind: "word", text: "↗" } };
}
