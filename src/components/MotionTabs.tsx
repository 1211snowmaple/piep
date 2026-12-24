import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Tabs, type TabsProps } from "@mantine/core";
import { transitionContent } from "@/lib/contentTransition";
import { holdRegionInPlace } from "@/lib/scroll";

interface MotionTabsProps extends TabsProps {
  /** ライブラリの結果はタブの下にある。普通のタブは自分でパネルを持つ。 */
  contentSelector?: string;
}

function MotionTabsRoot({ value, onChange, children, className, contentSelector, ...props }: MotionTabsProps) {
  const root = useRef<HTMLDivElement>(null);
  const stopHolding = useRef<() => void>(() => undefined);
  useEffect(() => () => stopHolding.current(), []);
  const [indicator, setIndicator] = useState<{ x: number; y: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const node = root.current;
    if (!node || props.orientation === "vertical" || (props.variant && props.variant !== "default")) return;
    const list = node.querySelector<HTMLElement>("[role=tablist]");
    const selected = list?.querySelector<HTMLElement>("[role=tab][aria-selected=true]");
    if (!list || !selected) { setIndicator(null); return; }
    const measure = () => {
      const bounds = node.getBoundingClientRect();
      const tab = selected.getBoundingClientRect();
      if (tab.width <= 0) return;
      const next = { x: tab.left - bounds.left, y: tab.bottom - bounds.top - 2, width: tab.width };
      setIndicator((current) => current?.x === next.x && current.y === next.y && current.width === next.width ? current : next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    observer.observe(selected);
    return () => observer.disconnect();
  }, [value, props.orientation, props.variant]);

  const change = (next: string | null) => {
    if (next === value) return;
    transitionContent(() => {
      // 届いた行は、測り終わるまでページを一時的に縮めることがある。タブの位置は保ち、
      // 利用者がまたスクロールしたらすぐに譲る。
      stopHolding.current();
      stopHolding.current = holdRegionInPlace(root.current);
      onChange?.(next);
    }, {
      content: () => contentSelector
        ? document.querySelector<HTMLElement>(contentSelector)
        : [...(root.current?.querySelectorAll<HTMLElement>("[role=tabpanel]") ?? [])]
          .find((panel) => !panel.hidden && panel.style.display !== "none") ?? null,
    });
  };

  return <Tabs {...props} ref={root} value={value} onChange={change}
    className={["motion-tabs", className].filter(Boolean).join(" ")}
    data-indicator-ready={Boolean(indicator) || undefined}>
    {children}
    {indicator && <span aria-hidden className="motion-tabs__indicator" style={{ width: indicator.width, transform: `translate(${indicator.x}px, ${indicator.y}px)` }} />}
  </Tabs>;
}

/** Mantine のタブの role、パネルの生存期間、矢印キーでの移動はそのまま使う。 */
export const MotionTabs = Object.assign(MotionTabsRoot, { List: Tabs.List, Tab: Tabs.Tab, Panel: Tabs.Panel });
