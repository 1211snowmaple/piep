import { Icons, type LucideIcon } from "@/lib/icons";
import type { WorkBlockInput } from "@/types/library";

export type EditorBlockType = "paragraph" | "heading" | "quote" | "image" | "link" | "separator" | "pageBreak";
export type EditorBlockValue = WorkBlockInput & { clientId: string; blockType: EditorBlockType };
export interface EditorValues { blocks: EditorBlockValue[] }

/** ブロックの種類。名前は追加のメニュー・ブロックの札・知らせで同じものを使う。 */
export const BLOCK_META: Record<EditorBlockType, { label: string; icon: LucideIcon }> = {
  paragraph: { label: "文章", icon: Icons.paragraph },
  heading: { label: "見出し", icon: Icons.heading },
  quote: { label: "引用", icon: Icons.quote },
  image: { label: "画像", icon: Icons.insertImage },
  link: { label: "URLカード", icon: Icons.link },
  separator: { label: "区切り", icon: Icons.remove },
  pageBreak: { label: "改ページ", icon: Icons.read },
};

/** 文字を持つブロックか。URL やキャプションは、探す・置き換える・校正するの対象にしない。 */
export const isTextBlock = (block: { blockType: string }): boolean => ["paragraph", "heading", "quote"].includes(block.blockType);

/** 探した語の一件。`occurrence` はそのブロックの中で何番目か。 */
export interface TextHit { clientId: string; index: number; occurrence: number; at: number }

export function findHits(blocks: readonly EditorBlockValue[], term: string): TextHit[] {
  if (!term) return [];
  const hits: TextHit[] = [];
  for (const [index, block] of blocks.entries()) {
    if (!isTextBlock(block)) continue;
    const text = String(block.text ?? "");
    let occurrence = 0;
    for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + term.length)) {
      hits.push({ clientId: block.clientId, index, occurrence, at });
      occurrence += 1;
    }
  }
  return hits;
}

export const editorType = (value: string): EditorBlockType => value === "page_break" ? "pageBreak" : value in BLOCK_META ? value as EditorBlockType : "paragraph";
export const persistedType = (value: EditorBlockType): string => value === "pageBreak" ? "page_break" : value;
export const isSafeDocumentLink = (value: unknown): boolean => {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};
export const makeBlock = (blockType: EditorBlockType = "paragraph"): EditorBlockValue => ({
  clientId: crypto.randomUUID(),
  blockType,
  text: blockType === "separator" || blockType === "pageBreak" || blockType === "image" ? null : "",
  assetId: null,
  attrsJson: blockType === "link" ? JSON.stringify({ label: "" }) : null,
});

/** 取り込んだときに絵が見つからなかった画像ブロックなら、元の参照（無ければ空文字）。 */
export function missingImageRef(attrsJson: string | null | undefined): string | null {
  try {
    const value = JSON.parse(attrsJson || "{}");
    if (value?.missing !== true) return null;
    return typeof value.sourceRef === "string" ? value.sourceRef : "";
  } catch { return null; }
}
export function withoutMissingImage(attrsJson: string | null | undefined): string | null {
  try {
    const { missing: _missing, sourceRef: _sourceRef, ...rest } = JSON.parse(attrsJson || "{}");
    return Object.keys(rest).length ? JSON.stringify(rest) : null;
  } catch { return attrsJson ?? null; }
}

export function linkLabel(attrsJson: string | null | undefined): string {
  try { const value = JSON.parse(attrsJson || "{}"); return typeof value.label === "string" ? value.label : ""; } catch { return ""; }
}
