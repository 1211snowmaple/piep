import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fitTagRow, observeTagRow } from "@shared/tagRow";

const gap = 4;

// デスクトップ版 TagRow と同じく、固定件数ではなく実際の横幅で表示数を決める。
// 「+N」を押すと onMore を呼ぶ。カードでは作品情報を開き、そこで全部のタグを見せる（デスクトップ版は吹き出しで出す）。
export function MobileTagRow({ tags, onTag, onMore }: { tags: string[]; onTag?: (tag: string) => void; onMore?: () => void }) {
  const rowRef = useRef<HTMLSpanElement>(null);
  const [visibleCount, setVisibleCount] = useState(tags.length);

  const measure = useCallback(() => {
    const row = rowRef.current;
    if (!row) return;
    const count = fitTagRow(row, gap);
    if (count !== null) setVisibleCount(count);
  }, []);

  // 札が変わったら測り直す。測る関数そのものは札を読まない。
  useLayoutEffect(() => measure(), [measure, tags]);
  useEffect(() => {
    const row = rowRef.current;
    return row ? observeTagRow(row, measure) : undefined;
  }, [measure]);

  if (!tags.length) return null;
  return <span className="work-tags" ref={rowRef} data-overflow={visibleCount < tags.length || undefined}>
    {tags.map((tag, index) => onTag
      ? <button type="button" className="work-tag" data-tag data-hidden={index >= visibleCount || undefined} key={`${tag}:${index}`} onClick={() => onTag(tag)}>#{tag}</button>
      : <span className="work-tag" data-tag data-hidden={index >= visibleCount || undefined} key={`${tag}:${index}`}>#{tag}</span>)}
    {tags.length > 1 && (onMore
      ? <button type="button" className="work-tag-overflow" data-tag-overflow data-hidden={visibleCount >= tags.length || undefined} aria-label={`ほか ${tags.length - visibleCount} 件のタグを作品情報で見る`} onClick={onMore}>{`+${tags.length - visibleCount}`}</button>
      : <span className="work-tag-overflow" data-tag-overflow data-hidden={visibleCount >= tags.length || undefined}>{`+${tags.length - visibleCount}`}</span>)}
  </span>;
}
