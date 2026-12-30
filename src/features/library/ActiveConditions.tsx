import { useLayoutEffect, useRef, useState } from "react";
import { Button, Popover } from "@mantine/core";
import { FilterToken } from "@/components/FilterToken";

export interface ActiveCondition {
  key: string;
  label: string;
  exclude?: boolean;
  onRemove: () => void;
}

/** 「ほか12」のボタンが取る幅と、札の間。 */
const MORE_WIDTH = 60;
const GAP = 6;

/**
 * 効いている条件を検索欄の中に並べる。
 *
 * 欄の下に別の行を足すと、条件を一つ付けるたびに一覧が下がる。欄に入り切らない分は
 * 「ほかN」にまとめ、押すと一つずつ外せる。
 */
export function ActiveConditions({ conditions }: { conditions: ActiveCondition[] }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(conditions.length);
  const identity = conditions.map((condition) => condition.key + condition.label).join("\0");

  useLayoutEffect(() => {
    const box = boxRef.current;
    const field = box?.parentElement;
    if (!box || !field) return;
    const fit = () => {
      const tokens = [...box.querySelectorAll<HTMLElement>("[data-condition]")];
      for (const token of tokens) token.hidden = false;
      const widths = tokens.map((token) => token.offsetWidth + GAP);
      let count = widths.length;
      if (box.scrollWidth > box.clientWidth + 1) {
        // 収まらないときの箱は、許された幅いっぱいになっている。
        const available = box.clientWidth;
        let used = MORE_WIDTH;
        count = 0;
        while (count < widths.length && used + widths[count] <= available) used += widths[count++];
      }
      tokens.forEach((token, index) => { token.hidden = index >= count; });
      setVisible(count);
    };
    fit();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    observer?.observe(field);
    return () => observer?.disconnect();
  }, [identity]);

  if (!conditions.length) return null;
  const rest = conditions.slice(visible);
  const token = ({ label, exclude, onRemove }: ActiveCondition) => <FilterToken label={label} tone={exclude ? "exclude" : "include"} onRemove={onRemove} />;
  return (
    <div ref={boxRef} className="active-conditions" role="group" aria-label="適用中の条件">
      {conditions.map((condition) => <span key={condition.key} data-condition>{token(condition)}</span>)}
      {rest.length > 0 && (
        <Popover position="bottom-start" shadow="md" withinPortal>
          <Popover.Target><Button size="compact-xs" variant="subtle" aria-label={`ほか${rest.length}件の条件を見る`}>ほか{rest.length}</Button></Popover.Target>
          <Popover.Dropdown><div className="active-conditions__rest">{rest.map((condition) => <span key={condition.key}>{token(condition)}</span>)}</div></Popover.Dropdown>
        </Popover>
      )}
    </div>
  );
}
