import { BRAND_GLYPHS, PROVIDER_BRANDS, providerLabel } from "@shared/brand/providers";

export { BRAND_GLYPHS };

type ProviderId = "pixiv" | "fanbox" | (string & {});

interface ProviderDefinition {
  id: ProviderId;
  label: string;
  shortLabel: string;
  color: string;
  softColor: string;
  homeUrl: string | null;
  description: string;
  capability: "available" | "planned";
  /**
   * この保存元に「プロフィール画像」という概念があるか。
   *
   * ある場合、置いていない人には保存元自身が「画像なし」の一枚を出す。piep も
   * それに倣う。概念そのものが無い保存元では、無いものを「無い画像」として
   * 見せても嘘になるので、人型やシリーズの記号のままにする。
   */
  hasProfileImages: boolean;
}

export const providers: Record<string, ProviderDefinition> = {
  pixiv: {
    id: "pixiv",
    ...PROVIDER_BRANDS.pixiv,
    shortLabel: "px",
    homeUrl: "https://www.pixiv.net/",
    description: "小説・シリーズ・作者ページ",
    capability: "available",
    hasProfileImages: true,
  },
  fanbox: {
    id: "fanbox",
    ...PROVIDER_BRANDS.fanbox,
    shortLabel: "fb",
    homeUrl: "https://www.fanbox.cc/",
    description: "投稿・クリエイターページ",
    capability: "available",
    hasProfileImages: true,
  },
};

export function getProvider(id: string): ProviderDefinition {
  return providers[id.toLowerCase()] ?? {
    id,
    label: providerLabel(id),
    shortLabel: (id || "?").slice(0, 2),
    color: "#68707A",
    softColor: "#F1F3F5",
    homeUrl: null,
    description: "外部ソース",
    capability: "planned",
    // 知らない保存元に何があるかは分からない。無い前提で扱う。
    hasProfileImages: false,
  };
}

export { sourcePageUrl as sourceUrl } from "@shared/sourcePageUrl";

export { externalBrand } from "@shared/brand/links";
export { ExternalServiceMark } from "@shared/ui/ExternalServiceMark";
