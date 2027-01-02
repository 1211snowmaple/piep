import type { CSSProperties } from "react";
import { externalBrand } from "../brand/links";
import { Icons } from "../icons";
import { BrandGlyph, ProviderGlyph } from "./ProviderMark";

/**
 * 外部サービスの印と名前。
 *
 * 印の描き方はアプリ全体で1つ ―― ここだけ別の見た目を持っていたので、同じ
 * サービスが画面によって違う大きさ・違う字の詰まり方で出ていた。取得元
 * （pixiv・FANBOX）は `ProviderGlyph`、それ以外は同じ `BrandGlyph` を通す。
 */
export function ExternalServiceMark({ url, arrow = true }: { url: string; /** 外へ出ることを示す矢印。 */ arrow?: boolean }) {
  const brand = externalBrand(url);
  return <span className="external-service-mark" style={{ "--external-brand": brand.color } as CSSProperties}>
    {brand.provider ? <ProviderGlyph provider={brand.provider} /> : <BrandGlyph glyph={brand.brandGlyph} />}
    <span className="external-service-mark__label">{brand.label}</span>
    {arrow && <Icons.externalLink size={13} aria-hidden="true" />}
  </span>;
}
