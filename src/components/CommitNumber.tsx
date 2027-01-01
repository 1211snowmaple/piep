import { useEffect, useRef, useState } from "react";
import { NumberInput, type NumberInputProps } from "@mantine/core";

/**
 * 打ち終えたときに一度だけ知らせる数の欄。打つたびに送ると、途中の数がそのまま設定になる。
 * 上限を超えた数は、上限に置き換えて欄に見せてから知らせる（途中の桁を黙って捨てない）。
 * 下限に届かない数は元へ戻す。止めるつもりの 0 を、いちばん小さい設定として保存しない。
 */
export function CommitNumber({ label, value, min, max, onCommit, ...props }: {
  label: string;
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
} & Pick<NumberInputProps, "w" | "suffix" | "disabled" | "styles" | "aria-describedby">) {
  const [draft, setDraft] = useState<number | string>(value);
  /** 最後に知らせた数。Enter のあとに欄を離れても、同じ数をもう一度は知らせない。 */
  const sent = useRef(value);
  useEffect(() => { setDraft(value); sent.current = value; }, [value]);
  const commit = () => {
    if (draft === "" || !Number.isFinite(Number(draft)) || Number(draft) < min) { setDraft(value); return; }
    const next = Math.min(max, Number(draft));
    setDraft(next);
    if (next === sent.current) return;
    sent.current = next;
    onCommit(next);
  };
  // 欄を離れずに画面が替わっても（「戻る」など）、打った数を落とさない。
  const leave = useRef(commit);
  leave.current = commit;
  useEffect(() => () => leave.current(), []);
  return <NumberInput {...props} aria-label={label} min={min} max={max} hideControls allowDecimal={false} allowNegative={false} clampBehavior="none" thousandSeparator="," value={draft} onChange={(next) => { setDraft(next); sent.current = value; }} onBlur={commit} onKeyDown={(event) => { if (event.key === "Enter") commit(); }} />;
}
