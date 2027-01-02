import { useCallback, useEffect, useRef, useState } from "react";
import { ActionIcon, Badge, Button, Group, Paper, Progress, Stack, Text, Tooltip } from "@mantine/core";
import { BetaBadge } from "@/components/BetaBadge";
import { DangerButton } from "@/components/DangerButton";
import { EditorNotice } from "@/features/editor/EditorNotice";
import { Icons, IconSize } from "@/lib/icons";
import { errorMessage } from "@/lib/format";
import {
  PROOFREAD_BATCH_CHARS,
  PROOFREAD_BATCH_SEGMENTS,
  proofreadSegments,
  type AssistEngine,
  type ProofreadSegment,
  type ProofreadSuggestion,
} from "@/services/assistApi";

/** 校正に回すのは、文字を持つブロックだけ。URL やキャプションは送らない。 */
const TEXT_BLOCKS = new Set(["paragraph", "heading", "quote"]);

interface ProofreadSource {
  clientId: string;
  blockType: string;
  text?: string | null;
}

/**
 * 送る単位に切り分ける。
 *
 * 一つのブロックが上限より長いときは、行の切れ目を優先して分けて送る。どれも
 * 同じブロックの身元を名乗るので、当てるときはブロックの本文全体の中で
 * 場所を一つに決め直す。
 */
export function buildProofreadBatches(blocks: ProofreadSource[], limit = PROOFREAD_BATCH_CHARS): ProofreadSegment[][] {
  const segments: ProofreadSegment[] = [];
  for (const block of blocks) {
    if (!TEXT_BLOCKS.has(block.blockType)) continue;
    const text = String(block.text ?? "");
    if (!text.trim()) continue;
    let piece = "";
    let pieceSize = 0;
    for (const line of text.split("\n")) {
      // Rust 側と同じく Unicode の文字数で数える。UTF-16 の途中では切らない。
      const chars = Array.from(line);
      if (piece && pieceSize + chars.length + 1 > limit) {
        segments.push({ id: block.clientId, text: piece });
        piece = "";
        pieceSize = 0;
      }
      // 改行の無い長い段落も、末尾まで送る。
      let offset = 0;
      while (chars.length - offset > limit) {
        segments.push({ id: block.clientId, text: chars.slice(offset, offset + limit).join("") });
        offset += limit;
      }
      const rest = chars.slice(offset).join("");
      pieceSize += chars.length - offset + (piece ? 1 : 0);
      piece = piece ? `${piece}\n${rest}` : rest;
    }
    if (piece.trim()) segments.push({ id: block.clientId, text: piece });
  }
  const batches: ProofreadSegment[][] = [];
  let batch: ProofreadSegment[] = [];
  let size = 0;
  for (const segment of segments) {
    const length = Array.from(segment.text).length;
    if (batch.length && (size + length > limit || batch.length >= PROOFREAD_BATCH_SEGMENTS)) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(segment);
    size += length;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/** `before` が本文にちょうど一度だけ現れるときだけ置き換える。決まらなければ `null`。 */
export function replaceOnce(text: string, before: string, after: string): string | null {
  const first = text.indexOf(before);
  if (!before || first < 0 || text.indexOf(before, first + 1) >= 0) return null;
  return text.slice(0, first) + after + text.slice(first + before.length);
}

type ProofreadStatus = "open" | "applied" | "dismissed" | "stale";
export interface ProofreadItem extends ProofreadSuggestion {
  key: string;
  status: ProofreadStatus;
}

/**
 * 校正を回す。止めると、送っている途中の一回の答えは捨て、そこで終える。
 *
 * 長い作品では何十回も問い合わせる。先に返ってきた分から順に並べ、
 * 終わりを待たずに直し始められるようにする。
 */
export function useProofread() {
  const [items, setItems] = useState<ProofreadItem[]>([]);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const runRef = useRef(0);
  // 離れた画面から、次の段落の本文を送り続けない。
  useEffect(() => () => { runRef.current += 1; }, []);

  // 止まった所から続けるための控え。何十回のうちの一回が失敗しただけで、最初から送り直さない。
  const planRef = useRef<{ engine: AssistEngine; batches: ProofreadSegment[][]; next: number } | null>(null);

  const read = useCallback(async () => {
    const plan = planRef.current;
    if (!plan) return;
    const { engine, batches } = plan;
    const run = ++runRef.current;
    setError(null);
    setRunning(true);
    try {
      for (let index = plan.next; index < batches.length; index += 1) {
        const found = await proofreadSegments(engine, batches[index]);
        if (runRef.current !== run) return;
        setItems((current) => {
          const seen = new Set(current.map((item) => `${item.segmentId}\u0001${item.before}`));
          const fresh = found
            .filter((item) => !seen.has(`${item.segmentId}\u0001${item.before}`))
            .map((item, offset) => ({ ...item, key: `${run}:${index}:${offset}`, status: "open" as const }));
          return [...current, ...fresh];
        });
        plan.next = index + 1;
        setProgress({ done: index + 1, total: batches.length });
      }
    } catch (caught) {
      if (runRef.current === run) setError(errorMessage(caught));
    } finally {
      if (runRef.current === run) setRunning(false);
    }
  }, []);
  const start = useCallback((engine: AssistEngine, batches: ProofreadSegment[][]) => {
    planRef.current = { engine, batches, next: 0 };
    setItems([]);
    setProgress({ done: 0, total: batches.length });
    return read();
  }, [read]);
  const cancel = useCallback(() => {
    runRef.current += 1;
    setRunning(false);
  }, []);
  const mark = useCallback((keys: ReadonlySet<string>, status: ProofreadStatus) => {
    if (!keys.size) return;
    setItems((current) => current.map((item) => keys.has(item.key) ? { ...item, status } : item));
  }, []);
  return { items, progress, running, error, start, resume: read, cancel, mark };
}

/** 変わる部分だけを強めて見せる。前後が同じ長い文字列を、目で突き合わせなくて済む。 */
function DiffText({ before, after }: { before: string; after: string }) {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
  const head = before.slice(0, prefix);
  const tail = before.slice(before.length - suffix);
  const removed = before.slice(prefix, before.length - suffix);
  const added = after.slice(prefix, after.length - suffix);
  return (
    <Text size="sm" className="proofread-diff">
      {head}
      {removed && <del>{removed}</del>}
      {added && <ins>{added}</ins>}
      {tail}
    </Text>
  );
}

const STATUS_LABEL: Record<Exclude<ProofreadStatus, "open">, string> = {
  applied: "修正しました",
  dismissed: "修正しません",
  stale: "本文が変わったため修正できません",
};

/** 右の列に出す校正の結果。プレビューと入れ替わり、本文は左に見えたままになる。 */
export function ProofreadPanel({
  onClose,
  items,
  progress,
  running,
  error,
  blockNumber,
  onApply,
  onDismiss,
  onJump,
  onCancel,
  onResume,
}: {
  onClose: () => void;
  items: ProofreadItem[];
  progress: { done: number; total: number };
  running: boolean;
  error: string | null;
  blockNumber: (segmentId: string) => number | null;
  onApply: (items: ProofreadItem[]) => void;
  onDismiss: (item: ProofreadItem) => void;
  onJump: (segmentId: string) => void;
  onCancel: () => void;
  onResume: () => void;
}) {
  const open = items.filter((item) => item.status === "open");
  const finished = !running && progress.total > 0 && progress.done === progress.total;
  const state = running
    ? `${progress.done}/${progress.total}回`
    : finished ? `候補${items.length}件・残り${open.length}件` : `${progress.done}/${progress.total}回で停止`;
  return (
    <section
      className="editor-pane proofread-panel"
      aria-label="本文の校正"
      onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); onClose(); } }}
    >
      <div className="editor-pane__head">
        <Text size="sm" fw={700}>本文の校正</Text>
        <BetaBadge />
        <Text size="xs" c="dimmed" className="editor-pane__stats" role="status">{state}</Text>
        <Group gap={4} wrap="nowrap" className="editor-pane__end">
          {running && <DangerButton size="compact-sm" onClick={onCancel}>中止</DangerButton>}
          {!running && open.length > 1 && <Button size="compact-sm" variant="default" onClick={() => onApply(open)}>残り{open.length}件をすべて修正</Button>}
          <Tooltip label="閉じてプレビューに戻る"><ActionIcon variant="subtle" color="gray" size={30} aria-label="校正を閉じる" onClick={onClose}><Icons.cancel size={IconSize.action} /></ActionIcon></Tooltip>
        </Group>
      </div>
      <div className="proofread-panel__progress">{running && <Progress size={3} radius={0} value={progress.total ? (progress.done / progress.total) * 100 : 0} animated aria-label="校正の進み具合" />}</div>
      <div className="proofread-panel__body piep-scroll-y">
        <Stack gap="sm">
          {!running && !finished && progress.total > 0 && <EditorNotice
            kind={error ? "error" : "info"}
            title={error ? "校正を続けられません" : "校正を途中で止めました"}
            message={error}
            actions={<Button size="xs" variant="default" onClick={onResume}>続きから校正</Button>}
          />}
          {finished && !items.length && <Text size="sm" c="dimmed" ta="center" py="xl">修正の候補は見つかりませんでした。</Text>}
          {items.length > 0 && <Paper withBorder className="proofread-list">
            {items.map((item) => {
              const number = blockNumber(item.segmentId);
              return (
                <div key={item.key} className="proofread-item" data-status={item.status}>
                  <div className="proofread-item__text">
                    <DiffText before={item.before} after={item.after} />
                    <Group gap={6} mt={2}>
                      <Badge size="xs" variant="light" color="gray">{item.kind}</Badge>
                      {number !== null && <Button size="compact-xs" variant="subtle" color="gray" onClick={() => onJump(item.segmentId)}>ブロック {number}へ</Button>}
                      {item.reason && <Text size="xs" c="dimmed">{item.reason}</Text>}
                    </Group>
                  </div>
                  {item.status === "open"
                    ? <Group gap={6} wrap="nowrap" className="proofread-item__actions"><Button size="compact-sm" variant="default" onClick={() => onDismiss(item)}>修正しない</Button><Button size="compact-sm" variant="default" onClick={() => onApply([item])}>修正する</Button></Group>
                    : <Text size="xs" className="proofread-item__state" c={item.status === "stale" ? "yellow.8" : "dimmed"}>{STATUS_LABEL[item.status]}</Text>}
                </div>
              );
            })}
          </Paper>}
          <Text size="xs" c="dimmed">誤字・脱字・変換ミスの候補をAIが挙げたものです。内容に誤りや抜けがある場合があります。本文は、押したものだけが変わり、直した後も「元に戻す」で取り消せます。</Text>
        </Stack>
      </div>
    </section>
  );
}
