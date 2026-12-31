import { BRAND_GLYPHS, providerLabel, type BrandGlyph as Glyph } from "../brand/providers";
import "../design/provider-mark.css";

/** 図か一・二文字の印。取得元でないサービスの印も同じ描き方にする。 */
export function BrandGlyph({ glyph }: { glyph: Glyph }) {
  return glyph.kind === "path"
    ? <span className="brand-word-glyph brand-word-glyph--pixiv"><svg viewBox="0 0 18 18" role="presentation"><path d={glyph.d} /></svg></span>
    : <span className="brand-word-glyph" data-wide={glyph.wide || undefined} data-chars={Math.min(2, [...glyph.text].length)}>{glyph.text}</span>;
}

/** 取得元の印だけ。行や見出しの頭に置くときも、素の印を span に入れずにこれを使う（字の並び線に引かれて上下にずれる）。 */
export function ProviderGlyph({ provider }: { provider: string }) {
  return <span className="provider-mark__icon" aria-hidden="true"><BrandGlyph glyph={BRAND_GLYPHS[provider.toLowerCase()] ?? { kind: "word", text: (provider || "?").slice(0, 2) }} /></span>;
}

/** 取得元の札。`compact` は印だけの正方形。 */
export function ProviderMark({ provider, compact = false, className }: { provider: string; compact?: boolean; className?: string }) {
  const id = provider.toLowerCase();
  const label = providerLabel(provider);
  return <span className={["provider-mark", `provider-mark--${id in BRAND_GLYPHS ? id : "other"}`, compact && "provider-mark--compact", className].filter(Boolean).join(" ")} role="img" aria-label={label}>
    <ProviderGlyph provider={provider} />
    {!compact && <span className="provider-mark__label">{label}</span>}
  </span>;
}
