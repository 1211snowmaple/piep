import { useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";

/** つまみの中心から、つまみを持ったとみなす距離。 */
const thumbReach = 24;
/** 押した指がこれより上下に動いたら、位置を変え始める。 */
const dragStart = 8;

/**
 * 本文の右端に縦に置く進み具合。
 *
 * 読んでいるあいだは薄い灰色の短い印だけを出し、作品全体のどこにいるかを示す（触れない）。
 * メニューを出しているときは、同じ場所がつまみになり、上下に動かして位置を変えられる。
 * 本文の右端と重なるので、つまみを外してただ押しただけなら位置を変えず、本文を押したのと同じに扱う。
 * 横向きの棒は本文の幅を取り、右端の印が画面からはみ出した。縦にすれば下の列はボタンだけで済む。
 */
export function ReaderRail({ progress, interactive, label, onPreview, onCommit, onTap }: {
  /** 0 から 1。動かしている最中は、指の位置の値。 */
  progress: number;
  interactive: boolean;
  /** 動かしている最中に、つまみの横へ出す文字。 */
  label: string;
  onPreview: (value: number) => void;
  onCommit: (value: number) => void;
  /** つまみ以外を、動かさずに押した。 */
  onTap: (event: MouseEvent<HTMLDivElement>) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  // 指を離したあとに届く取りこぼしの知らせで、二度動かさない。
  const active = useRef(false);
  /** 押し始めた高さ。つまみを持つか、ここから上下に動くまでは、位置を変えない。 */
  const pressed = useRef<number | null>(null);
  const dragged = useRef(false);
  /** つまみの中心と指の差。つまんだだけでは動かさず、動いた分だけ動かす。 */
  const offset = useRef(0);
  const moved = useRef(false);
  const value = Math.min(1, Math.max(0, progress));

  const valueAt = (clientY: number) => {
    const track = trackRef.current?.getBoundingClientRect();
    if (!track || track.height <= 0) return value;
    return Math.min(1, Math.max(0, (clientY - offset.current - track.top) / track.height));
  };

  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (!interactive) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    pressed.current = event.clientY;
    dragged.current = false;
    moved.current = false;
    offset.current = 0;
    const track = trackRef.current?.getBoundingClientRect();
    const apart = track ? event.clientY - (track.top + value * track.height) : Infinity;
    if (Math.abs(apart) > thumbReach) return;
    offset.current = apart;
    active.current = true;
    dragged.current = true;
    setDragging(true);
  };
  const grab = (clientY: number) => {
    active.current = true;
    dragged.current = true;
    moved.current = true;
    setDragging(true);
    onPreview(valueAt(clientY));
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (!active.current) {
      if (pressed.current !== null && Math.abs(event.clientY - pressed.current) > dragStart) grab(event.clientY);
      return;
    }
    if (!moved.current && Math.abs(event.clientY - (pressed.current ?? event.clientY)) < 2) return;
    moved.current = true;
    onPreview(valueAt(event.clientY));
  };
  const up = (event: PointerEvent<HTMLDivElement>) => {
    pressed.current = null;
    if (!active.current) return;
    active.current = false;
    setDragging(false);
    if (moved.current) onCommit(valueAt(event.clientY));
  };
  const cancel = () => {
    pressed.current = null;
    if (!active.current) return;
    active.current = false;
    setDragging(false);
    if (moved.current) onCommit(value);
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const steps: Record<string, number> = { ArrowDown: 0.01, ArrowRight: 0.01, ArrowUp: -0.01, ArrowLeft: -0.01, PageDown: 0.1, PageUp: -0.1 };
    const step = steps[event.key];
    const next = event.key === "Home" ? 0 : event.key === "End" ? 1 : step === undefined ? null : Math.min(1, Math.max(0, value + step));
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    onCommit(next);
  };

  return <div className="reader-rail" data-interactive={interactive || undefined} data-dragging={dragging || undefined} style={{ "--reader-rail-value": value } as CSSProperties}
    role="slider" aria-orientation="vertical" aria-label="読書位置" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value * 100)} aria-valuetext={label}
    aria-hidden={!interactive} tabIndex={interactive ? 0 : -1}
    onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} onLostPointerCapture={cancel} onKeyDown={key}
    onClick={(event) => { if (!dragged.current) onTap(event); }}>
    <div className="reader-rail-track" ref={trackRef}>
      <span className="reader-rail-fill" />
      <span className="reader-rail-thumb">{dragging && <span className="reader-rail-bubble">{label}</span>}</span>
    </div>
  </div>;
}
