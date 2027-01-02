import { useEffect, useRef, useState, type PointerEvent } from "react";

/**
 * 本文の文字の選択。
 *
 * 読んでいる指が少し止まっただけで選択が始まると、読むのを邪魔する。指では「文字を選ぶ」を押した
 * 間だけ選べるようにし、選択を解くか本文を軽く押せば、そのまま読書へ戻る。範囲の広げ方・コピー・
 * 検索は OS に任せる。マウスのドラッグは読む動きと重ならないので、いつでも選べる。
 */
export function useReaderSelection() {
  const [on, setOn] = useState(false);
  const [mouse, setMouse] = useState(false);
  const active = useRef(false);
  const started = useRef(false);
  const root = useRef<HTMLElement | null>(null);
  const selected = () => {
    const selection = window.getSelection();
    return Boolean(selection && !selection.isCollapsed && selection.anchorNode && root.current?.contains(selection.anchorNode));
  };
  const change = (next: boolean) => { active.current = next; started.current = false; setOn(next); };
  useEffect(() => {
    // 選んだ範囲が消えたら（コピーした、ほかを押した）、選ぶのを終える。
    const changed = () => {
      if (selected()) started.current = true;
      else if (started.current) change(false);
    };
    document.addEventListener("selectionchange", changed);
    return () => { document.removeEventListener("selectionchange", changed); if (selected()) window.getSelection()?.removeAllRanges(); };
  }, []);
  return {
    /** 「文字を選ぶ」を押してある。 */
    on,
    /** 本文の文字を選べる。 */
    enabled: on || mouse,
    toggle: () => {
      if (active.current && selected()) window.getSelection()?.removeAllRanges();
      change(!active.current);
    },
    /** 「戻る」で、本を閉じる前に選ぶのを終える。選んでいなければ false。 */
    stop: () => {
      if (!active.current && !selected()) return false;
      if (selected()) window.getSelection()?.removeAllRanges();
      change(false);
      return true;
    },
    selecting: () => active.current || selected(),
    /** 本文を軽く押した。選ぶのを終えたときは true を返し、その一押しでページや帯を動かさない。 */
    finish: () => {
      if (!active.current) return selected();
      if (!selected()) change(false);
      return true;
    },
    handlers: {
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        root.current = event.currentTarget;
        setMouse(event.pointerType === "mouse");
      },
    },
  };
}
