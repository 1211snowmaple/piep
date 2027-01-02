import { formatNumber } from "@/lib/format";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import { ActionIcon, Alert, Badge, Box, Button, Group, Modal, SegmentedControl, Text, Tooltip } from "@mantine/core";
import { useDebouncedValue, useElementSize, useLocalStorage } from "@mantine/hooks";
import { RevisionMetadataDiff } from "./RevisionMetadataDiff";
import { LoadingState } from "./AsyncState";
import type { RevisionMetadata } from "@/services/workInspectionApi";
import { changeHunks, compactTextDiff, sideBySideRows, type DisplayDiffPart, type SideBySideCell } from "@shared/textDiff";
import { useTextDiff } from "@shared/useTextDiff";
import { overviewMarks, type OverviewKind, type OverviewMark } from "@/lib/diffOverview";
import { Icons, IconSize } from "@/lib/icons";

/** これより狭いと、左右に並べても1行が短くなりすぎて読めない。 */
const SIDE_BY_SIDE_MIN_WIDTH = 640;

type DiffLayout = "side" | "inline";

interface RevisionDiffProps {
  beforeMetadata?: RevisionMetadata;
  afterMetadata?: RevisionMetadata;
  beforeVersion: number | null;
  afterVersion: number;
  beforeText: string | null;
  afterText: string;
  beforeLabel?: string;
  afterLabel?: string;
  /** 見出しの横に添える一言。 */
  note?: string;
  actions?: ReactNode;
}

/** 版どうしの違い。狭ければ、同じ中身を窓いっぱいに広げて読み比べられる。 */
export function RevisionDiff(props: RevisionDiffProps) {
  const [wide, setWide] = useState(false);
  const shared = useDiffPlace(props);
  return <>
    <RevisionDiffView {...props} {...shared} active={!wide} onToggleWide={() => setWide(true)} />
    <Modal fullScreen opened={wide} onClose={() => setWide(false)} withCloseButton={false} aria-label="変更を広げて表示" classNames={{ body: "revision-diff-wide" }}>
      <RevisionDiffView {...props} {...shared} wide onToggleWide={() => setWide(false)} />
    </Modal>
  </>;
}

/** 読んでいる場所と見せ方。広げても戻しても、同じ変更から続けられるよう二つの枠で分け合う。 */
interface DiffPlace { hunk: number; fraction: number; /** 選んだ変更が見えているか。送って離れたら、その変更ではなく今の位置へ戻す。 */ seen: boolean }
interface SharedPlace {
  place: RefObject<DiffPlace>;
  view: "changes" | "text";
  setView: (view: "changes" | "text") => void;
}

function useDiffPlace({ beforeText, afterText, beforeVersion, afterVersion, beforeLabel, afterLabel }: RevisionDiffProps): SharedPlace {
  const [view, setView] = useState<"changes" | "text">("changes");
  const place = useRef<DiffPlace>({ hunk: -1, fraction: 0, seen: false });
  useLayoutEffect(() => { place.current = { hunk: -1, fraction: 0, seen: false }; }, [beforeText, afterText]);
  useEffect(() => setView("changes"), [afterVersion, beforeVersion, beforeLabel, afterLabel]);
  return { place, view, setView };
}

/** 最初から窓いっぱいで見せる比べ方。ほかの画面の途中で、離れずに確かめるために使う。 */
export function RevisionDiffModal({ opened, onClose, ...props }: RevisionDiffProps & { opened: boolean; onClose: () => void }) {
  const shared = useDiffPlace(props);
  return (
    <Modal fullScreen opened={opened} onClose={onClose} withCloseButton={false} aria-label="変更の比較" classNames={{ body: "revision-diff-wide" }}>
      <RevisionDiffView {...props} {...shared} wide onToggleWide={onClose} closes />
    </Modal>
  );
}

function RevisionDiffView({ beforeMetadata, afterMetadata, beforeVersion, afterVersion, beforeText, afterText, beforeLabel, afterLabel, note, actions, place, view, setView, active = true, wide = false, closes = false, onToggleWide }: RevisionDiffProps & SharedPlace & { active?: boolean; wide?: boolean; closes?: boolean; onToggleWide: () => void }) {
  // 読み比べ方は版ごとに変わるものではないので、次に開いたときも同じにする。
  const [layout, setLayout] = useLocalStorage<DiffLayout>({ key: "piep.revision-diff-layout", defaultValue: "side", getInitialValueInEffect: false });
  const { ref: sizeRef, width } = useElementSize();
  // 幅を測る前の1回目は、並べて描いてから畳むとちらつくので並べないでおく。
  const roomy = width >= SIDE_BY_SIDE_MIN_WIDTH;
  const effectiveLayout: DiffLayout = roomy ? layout : "inline";
  const { diff, pending } = useTextDiff(beforeText, afterText);
  // 大半の比較はすぐ終わる。そのたびに「計算しています」が一瞬出るとちらつくので、
  // 待ちが長引いたときだけ出す。
  const [slow] = useDebouncedValue(pending, 250);
  const displayParts = useMemo(() => diff ? compactTextDiff(diff.parts) : [], [diff]);
  const resolvedBeforeLabel = beforeLabel ?? (beforeVersion === null ? null : `第${beforeVersion}版`);
  const resolvedAfterLabel = afterLabel ?? `第${afterVersion}版`;

  const views = beforeVersion !== null && <SegmentedControl
    size="sm"
    aria-label="履歴の表示方法"
    value={view === "text" ? "text" : effectiveLayout}
    onChange={(value) => {
      if (value === "text") return setView("text");
      setView("changes");
      setLayout(value as DiffLayout);
    }}
    data={[
      ...(roomy ? [{ value: "side", label: "左右に並べる" }] : []),
      { value: "inline", label: "1列" },
      { value: "text", label: "全文" },
    ]}
  />;
  const wideLabel = closes ? "閉じる" : wide ? "元の大きさに戻す" : "窓いっぱいに広げる";
  const WideIcon = closes ? Icons.cancel : wide ? Icons.fullscreenExit : Icons.maximize;
  const expand = <Tooltip label={wideLabel}><ActionIcon variant="default" size={36} aria-label={wideLabel} onClick={onToggleWide}><WideIcon size={IconSize.action} /></ActionIcon></Tooltip>;
  const showsDiff = view === "changes" && beforeVersion !== null && !pending && Boolean(diff?.changed);

  return <div className="revision-diff" ref={sizeRef} data-wide={wide || undefined}>
    <div className="revision-diff__header">
      <Text fw={700}>{resolvedBeforeLabel === null ? `${resolvedAfterLabel}の本文` : `${resolvedBeforeLabel} → ${resolvedAfterLabel} の変更`}</Text>
      {diff?.changed && <Group gap={10} wrap="nowrap" className="revision-diff__counts" aria-label={`追加${diff.addedCharacters}字、削除${diff.removedCharacters}字`}>
        <span data-kind="added">+{formatNumber(diff.addedCharacters)}字</span>
        <span data-kind="removed">−{formatNumber(diff.removedCharacters)}字</span>
        {diff.granularity === "range" && <Badge size="sm" color="gray" variant="light">大きな変更</Badge>}
      </Group>}
      {note && <Text size="xs" c="dimmed" className="revision-diff__note">{note}</Text>}
      {!wide && actions && <div className="revision-diff__actions">{actions}</div>}
    </div>

    {beforeMetadata && afterMetadata && <RevisionMetadataDiff before={beforeMetadata} after={afterMetadata} />}

    {showsDiff
      ? <DiffContent place={place} active={active} focus={wide} parts={displayParts} layout={effectiveLayout} beforeLabel={resolvedBeforeLabel ?? ""} afterLabel={resolvedAfterLabel} label={`${resolvedBeforeLabel}から${resolvedAfterLabel}への本文差分`} views={views} expand={expand} />
      : <>
        <div className="revision-diff__toolbar">{views}<div className="revision-diff__tools">{expand}</div></div>
        {view === "text" || beforeVersion === null
          ? <FilledText>{afterText || "本文がありません"}</FilledText>
          : pending
            ? slow ? <LoadingState label="本文の差分を計算しています" /> : <Box mih={160} aria-busy="true" />
            : <Alert color="gray">本文の変更はありません。</Alert>}
      </>}
  </div>;
}

function FilledText({ children }: { children: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useFillHeight(ref);
  return <div ref={ref} className="version-preview__text piep-scroll-y" role="region" aria-label="本文" tabIndex={0}>{children}</div>;
}

/**
 * 本文の枠を、画面を送る前に見えている残りの高さに合わせる。枠の中だけを送れば読み比べられ、
 * 上の操作は動かない。画面を送った量では高さを変えない（送るたびに枠が伸び縮みするため）。
 */
function useFillHeight(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const element = ref.current;
    const root = element?.closest<HTMLElement>(".revision-diff-wide, .page");
    if (!element || !root) return;
    const measure = () => {
      const top = element.getBoundingClientRect().top - root.getBoundingClientRect().top;
      const above = root.classList.contains("page") ? 48 : 0;
      element.style.setProperty("--diff-height", `${Math.floor(window.innerHeight - above - top - 24)}px`);
    };
    measure();
    window.addEventListener("resize", measure);
    if (typeof ResizeObserver === "undefined") return () => window.removeEventListener("resize", measure);
    // 上の差分（作品情報や画像）が後から伸びると、枠の始まる位置が変わる。
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  });
}

/** 端に着いたボタン。`disabled` にすると焦点が外れて、続くキーが効かなくなる。 */
const edge = (reached: boolean) => ({ "aria-disabled": reached || undefined, "data-disabled": reached || undefined });

/**
 * 差分の本文。横に、どこが変わったかを示す帯（エディタの概観ルーラーにあたる）と、
 * 変更を一つずつ前後へ辿る操作を添える。
 */
function DiffContent({ place, active, focus, parts, layout, beforeLabel, afterLabel, label, views, expand }: { place: RefObject<DiffPlace>; active: boolean; focus: boolean; parts: DisplayDiffPart[]; layout: DiffLayout; beforeLabel: string; afterLabel: string; label: string; views: ReactNode; expand: ReactNode }) {
  const contentRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  useFillHeight(contentRef);
  const hunkTops = useRef<number[]>([]);
  const [marks, setMarks] = useState<OverviewMark[]>([]);
  const [viewport, setViewport] = useState<{ top: number; height: number } | null>(null);
  const [current, setCurrentState] = useState(-1);
  // React が描き直す前に届く、キーの連続入力で読む。
  const currentRef = useRef(-1);
  const setCurrent = useCallback((index: number) => {
    currentRef.current = index;
    place.current.hunk = index;
    place.current.seen = true;
    setCurrentState(index);
  }, [place]);

  const { hunks: hunkOf, total } = useMemo(() => changeHunks(parts), [parts]);

  const rows = useMemo(() => layout === "side" ? sideBySideRows(parts) : null, [layout, parts]);

  const renderCell = (cell: SideBySideCell) => {
    const hunk = hunkOf[cell.index];
    const currentHunk = hunk === current || undefined;
    if (cell.kind === "added") return <ins key={cell.index} className="revision-diff__part" data-kind="added" data-hunk={hunk} data-current={currentHunk}>{cell.value}</ins>;
    if (cell.kind === "removed") return <del key={cell.index} className="revision-diff__part" data-kind="removed" data-hunk={hunk} data-current={currentHunk}>{cell.value}</del>;
    return <span key={cell.index}>{cell.value}</span>;
  };

  const updateViewport = useCallback(() => {
    const element = contentRef.current;
    if (!element || element.scrollHeight <= element.clientHeight) return setViewport(null);
    setViewport({ top: element.scrollTop / element.scrollHeight, height: element.clientHeight / element.scrollHeight });
  }, []);

  useLayoutEffect(() => {
    const element = contentRef.current;
    if (!element) return;
    const measure = () => {
      const base = element.getBoundingClientRect().top - element.scrollTop;
      const tops: number[] = [];
      const spans = Array.from(element.querySelectorAll<HTMLElement>(".revision-diff__part"), (part) => {
        const rect = part.getBoundingClientRect();
        const hunk = Number(part.dataset.hunk);
        if (tops[hunk] === undefined) tops[hunk] = rect.top - base;
        return { kind: part.dataset.kind as OverviewKind, top: rect.top - base, bottom: rect.bottom - base };
      });
      hunkTops.current = tops;
      setMarks(element.scrollHeight > element.clientHeight ? overviewMarks(spans, element.scrollHeight, element.clientHeight) : []);
      updateViewport();
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [parts, layout, updateViewport]);

  useEffect(() => {
    const element = contentRef.current;
    if (!element) return;
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(updateViewport);
      if (!activeRef.current) return;
      const top = hunkTops.current[place.current.hunk];
      place.current.fraction = element.scrollTop / element.scrollHeight;
      place.current.seen = top !== undefined && top >= element.scrollTop - 1 && top < element.scrollTop + element.clientHeight;
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener("scroll", onScroll);
    };
  }, [place, updateViewport]);

  // 広げた枠と元の枠、並べ方の違いで行の高さが変わる。見ていた変更か、送った割合で同じ所へ戻す。
  useEffect(() => {
    const element = contentRef.current;
    if (!element || !active) return;
    const { hunk, fraction, seen } = place.current;
    setCurrent(hunk < total ? hunk : -1);
    const top = seen ? hunkTops.current[hunk] : undefined;
    element.scrollTop = top === undefined ? fraction * element.scrollHeight : Math.max(0, top - element.clientHeight / 3);
  }, [active, layout, parts, place, setCurrent, total]);
  // 広げた枠は、開いてすぐ N・P キーと矢印キーで読み進められるようにする。
  useEffect(() => { if (focus) contentRef.current?.focus({ preventScroll: true }); }, [focus]);

  /** いま選んでいる変更が画面に見えていればそこから、見えていなければ読者がスクロールした位置から辿る。 */
  const go = (direction: 1 | -1) => {
    const element = contentRef.current;
    const tops = hunkTops.current;
    if (!element || !tops.length) return;
    const viewTop = element.scrollTop;
    const viewBottom = viewTop + element.clientHeight;
    const current = currentRef.current;
    let target = -1;
    if (current >= 0 && tops[current] >= viewTop - 1 && tops[current] < viewBottom) target = current + direction;
    else if (direction === 1) target = tops.findIndex((top) => top >= viewTop - 1);
    else for (let index = tops.length - 1; index >= 0 && target < 0; index -= 1) if (tops[index] < viewTop) target = index;
    if (target < 0 || target >= tops.length) return;
    setCurrent(target);
    element.scrollTo({ top: Math.max(0, tops[target] - element.clientHeight / 3) });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key !== "n" && key !== "p") return;
    event.preventDefault();
    go(key === "n" ? 1 : -1);
  };

  const jump = (event: MouseEvent<HTMLDivElement>) => {
    const element = contentRef.current;
    if (!element) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = (event.clientY - rect.top) / rect.height;
    element.scrollTo({ top: fraction * element.scrollHeight - element.clientHeight / 2 });
  };

  return <div onKeyDown={onKeyDown}>
    <div className="revision-diff__toolbar">
      {views}
      {/* 小さな矢印の四角が数字の両脇に浮いていて、押しにくく、部品の残骸に
          見えた。言葉の付いたボタンを一つにつないで、押す場所を広くする。 */}
      <div className="revision-diff__tools">
      <Button.Group className="revision-diff__stepper">
        <Tooltip label="P キー"><Button variant="default" size="sm" leftSection={<Icons.up size={IconSize.action} />} aria-label="前の変更" {...edge(current === 0)} onClick={() => go(-1)}>前の変更</Button></Tooltip>
        <Button.GroupSection variant="default" size="sm" className="revision-diff__position" aria-live="polite" aria-label={current < 0 ? `変更${total}か所` : `${total}か所中${current + 1}か所目の変更`}>
          {current < 0 ? "–" : formatNumber(current + 1)} / {formatNumber(total)}
        </Button.GroupSection>
        <Tooltip label="N キー"><Button variant="default" size="sm" rightSection={<Icons.down size={IconSize.action} />} aria-label="次の変更" {...edge(current === total - 1)} onClick={() => go(1)}>次の変更</Button></Tooltip>
      </Button.Group>
      {expand}
      </div>
    </div>
    <div className="revision-diff__frame" data-overview={viewport ? "" : undefined}>
      <div ref={contentRef} data-autofocus={focus || undefined} className="revision-diff__content" data-layout={layout} role="region" tabIndex={0} aria-label={label}>
        {rows ? <>
          <div className="revision-diff__side-head" aria-hidden="true"><span>{beforeLabel}</span><span>{afterLabel}</span></div>
          {rows.map((row, index) => row.kind === "omitted"
            ? <span key={index} className="revision-diff__omission">{row.value}</span>
            : <div key={index} className="revision-diff__row">
                <div>{row.before.map(renderCell)}</div>
                <div>{row.after.map(renderCell)}</div>
              </div>)}
        </> : parts.map((part, index) => {
          const hunk = hunkOf[index];
          const currentHunk = hunk === current || undefined;
          if (part.kind === "added") return <ins key={index} className="revision-diff__part" data-kind="added" data-hunk={hunk} data-current={currentHunk}>{part.value}</ins>;
          if (part.kind === "removed") return <del key={index} className="revision-diff__part" data-kind="removed" data-hunk={hunk} data-current={currentHunk}>{part.value}</del>;
          if (part.kind === "omitted") return <span key={index} className="revision-diff__omission">{part.value}</span>;
          return <span key={index}>{part.value}</span>;
        })}
      </div>
      {viewport && <div className="revision-diff__overview" aria-hidden="true" title="クリックでその位置へ移動" onClick={jump}>
        {marks.map((mark, index) => <span key={index} className="revision-diff__overview-mark" data-kind={mark.kind} style={{ top: `${mark.top * 100}%`, height: `${mark.height * 100}%` }} />)}
        <span className="revision-diff__overview-viewport" style={{ top: `${viewport.top * 100}%`, height: `${viewport.height * 100}%` }} />
      </div>}
    </div>
  </div>;
}
