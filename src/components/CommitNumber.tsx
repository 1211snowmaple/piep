import { useEffect, useState } from "react";
import { NumberInput, type NumberInputProps } from "@mantine/core";

/**
 * 打ち終えたときに一度だけ知らせる数の欄。打つたびに送ると、途中の数がそのまま設定になる。
 * 範囲の外は、いちばん近い上限か下限に置き換えて欄に見せてから知らせる（途中の桁を黙って捨てない）。
 */
export function CommitNumber({ label, value, min, max, onCommit, ...props }: {
  label: string;
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
} & Pick<NumberInputProps, "w" | "suffix" | "disabled" | "styles" | "aria-describedby">) {
  const [draft, setDraft] = useState<number | string>(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (draft === "" || !Number.isFinite(Number(draft))) { setDraft(value); return; }
    const next = Math.min(max, Math.max(min, Number(draft)));
    setDraft(next);
    if (next !== value) onCommit(next);
  };
  return <NumberInput {...props} aria-label={label} min={min} max={max} hideControls allowDecimal={false} allowNegative={false} clampBehavior="none" thousandSeparator="," value={draft} onChange={setDraft} onBlur={commit} onKeyDown={(event) => { if (event.key === "Enter") commit(); }} />;
}
