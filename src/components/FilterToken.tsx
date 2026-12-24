import { Pill } from "@mantine/core";

type FilterTokenTone = "include" | "exclude";

/**
 * 選んだ絞り込み条件は、どこに出ても同じ見た目にする。
 *
 * 以前は絞り込みの引き出しが Mantine の灰色の Pill、適用中の条件の行が青い Badge で、
 * 同じ状態なのに無関係に見えた。両方を Pill にすると、PillsInput の中の小さな
 * 削除ボタンの動きも保てる。
 */
export function FilterToken({
  label,
  onRemove,
  tone = "include",
}: {
  label: string;
  onRemove: () => void;
  tone?: FilterTokenTone;
}) {
  return (
    <Pill
      className="filter-token"
      data-tone={tone}
      withRemoveButton
      onRemove={onRemove}
      removeButtonProps={{ "aria-label": `${label}を解除`, "aria-hidden": false, tabIndex: 0 }}
    >
      {label}
    </Pill>
  );
}
