import { useEffect, useState, type RefObject } from "react";

/** 決めた行数で切れているか。回転や文字の大きさで行数が変わったら測り直す。 */
export function useClamped(ref: RefObject<HTMLElement | null>, text: string, open: boolean): boolean {
  const [clamped, setClamped] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || open) return;
    const measure = () => setClamped(node.scrollHeight > node.clientHeight + 2);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, text, open]);
  return clamped;
}
