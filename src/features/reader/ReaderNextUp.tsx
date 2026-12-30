import { Box, Button, Text, UnstyledButton } from "@mantine/core";
import { candidatesAt, CANDIDATES_SHOWN } from "@shared/nextReads";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { WorkCover } from "@/components/WorkCover";
import { shelfEntry } from "@/features/library/shelf";
import { Icons, IconSize } from "@/lib/icons";
import { formatNumber } from "@/lib/format";
import { readingCharsPerMinute } from "@/lib/advancedSettings";
import { shelfNeighbors, shelfNextReads, type ShelfNeighbor, type ShelfNeighbors, type ShelfNextRead, type ShelfNextReads } from "@/services/shelfApi";

/**
 * 字数から読む時間の目安（分）。1分未満も「約1分」にする。
 *
 * 速さは詳細設定の「読む速さ」（既定 550字/分）。日本語の小説でよく言われる
 * 400〜600字/分のなかほどで、人によって倍は違うので、「約」を付けた目安として
 * だけ使う。
 */
export function readingMinutes(chars: number, charsPerMinute = readingCharsPerMinute()): number {
  return Math.max(1, Math.round(chars / charsPerMinute));
}

/** 「約N分」「約1時間20分」。長編で「約140分」と出されても量が掴めない。 */
export function formatReadingTime(chars: number, charsPerMinute = readingCharsPerMinute()): string {
  const minutes = readingMinutes(chars, charsPerMinute);
  if (minutes < 60) return `約${minutes}分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `約${hours}時間${rest}分` : `約${hours}時間`;
}

function orderTitle(order: ShelfNeighbors): string {
  if (order.kind === "collection") return `コレクション「${order.title}」`;
  return order.title ? `シリーズ「${order.title}」` : "シリーズ";
}

/** 前後の一話。前と次は同じ大きさの札にする。 */
function NeighborTile({ side, card, onOpen }: { side: "previous" | "next"; card: ShelfNeighbor; onOpen: (path: string) => void }) {
  const work = shelfEntry(card);
  const label = side === "next" ? "次の話" : "前の話";
  return (
    <UnstyledButton className={`reader-neighbor reader-neighbor--${side}`} onClick={() => onOpen(`/reader/${card.id}`)} aria-label={`${label}：${card.title}`}>
      <WorkCover work={work} variant="compact" />
      <Box className="reader-neighbor__body">
        <Box className="reader-neighbor__label">
          {side === "previous" && <Icons.previous size={IconSize.inline} aria-hidden />}
          <span>{label}</span>
          {side === "next" && <Icons.next size={IconSize.inline} aria-hidden />}
        </Box>
        <Text fw={700} className="line-clamp-2">{card.title}</Text>
        <Text size="xs" c={card.resumable ? "piep" : "dimmed"} className="line-clamp-1">{card.resumable ? "読みかけ・続きから" : `${formatNumber(work.textLength)}字 · ${formatReadingTime(work.textLength)}`}</Text>
      </Box>
    </UnstyledButton>
  );
}

function GroupHeading({ title, note, children }: { title: string; note?: string; children?: ReactNode }) {
  return (
    <Box className="reader-next-up__heading">
      <Text component="h2" size="sm" fw={700} className="line-clamp-1">{title}{note && <Text span size="xs" c="dimmed" ml={8}>{note}</Text>}</Text>
      <Box className="reader-next-up__actions">{children}</Box>
    </Box>
  );
}

/** 読む順のある並びの、前と次。広ければ左右に、狭ければ次を上にして並べる。 */
function OrderGroup({ order, path, onOpen }: { order: ShelfNeighbors; path: string | null; onOpen: (path: string) => void }) {
  const title = orderTitle(order);
  return (
    <Box component="section" className="reader-order" aria-label={title}>
      <GroupHeading title={title} note={`${order.position} / ${order.total}`}>
        {path && <Button size="compact-xs" variant="subtle" color="gray" aria-label={`${title}をすべて見る`} onClick={() => onOpen(path)}>すべて見る</Button>}
      </GroupHeading>
      <Box className="reader-order__pair">
        {order.previous && <NeighborTile side="previous" card={order.previous} onOpen={onOpen} />}
        {order.next ? <NeighborTile side="next" card={order.next} onOpen={onOpen} /> : <Text size="sm" className="reader-order__end">保存済みの分ではここまでです</Text>}
      </Box>
    </Box>
  );
}

function CandidateTile({ card, kind, onOpen }: { card: ShelfNextRead; kind: ShelfNextReads["kind"]; onOpen: (path: string) => void }) {
  const work = shelfEntry(card);
  return (
    <UnstyledButton className="reader-candidate" onClick={() => onOpen(`/reader/${card.id}`)} aria-label={`${card.title}を読む`}>
      <WorkCover work={work} variant="compact" />
      <Box className="reader-candidate__body">
        <Text size="sm" fw={600} className="line-clamp-2">{card.title}</Text>
        {kind !== "author" && <Text size="xs" c="dimmed" className="line-clamp-1">{work.authorName}</Text>}
        <Text size="xs" c={card.resumable ? "piep" : "dimmed"} className="line-clamp-1">{card.resumable ? "読みかけ" : formatReadingTime(work.textLength)}</Text>
        {kind === "similar" && card.sharedTags.length > 0 && <Text size="xs" c="dimmed" className="line-clamp-1">共通：{card.sharedTags.join("、")}</Text>}
      </Box>
    </UnstyledButton>
  );
}

/** 候補の一つのまとまり。多いときは同じ場所で入れ替え、下の物を動かさない。 */
function CandidateGroup({ group, title, path, onOpen }: { group: ShelfNextReads; title: string; path: string | null; onOpen: (path: string) => void }) {
  const [turn, setTurn] = useState(0);
  return (
    <Box component="section" aria-label={title}>
      <GroupHeading title={title}>
        {group.works.length > CANDIDATES_SHOWN && <Button size="compact-xs" variant="subtle" color="gray" aria-label={`${title}のほかの候補`} onClick={() => setTurn((value) => value + 1)}>ほかの候補</Button>}
        {path && <Button size="compact-xs" variant="subtle" color="gray" aria-label={`${title}をすべて見る`} onClick={() => onOpen(path)}>すべて見る</Button>}
      </GroupHeading>
      <Box className="reader-next-up__grid">
        {candidatesAt(group.works, turn).map((card) => <CandidateTile key={card.id} card={card} kind={group.kind} onOpen={onOpen} />)}
      </Box>
    </Box>
  );
}

/**
 * 次に読む作品。本文の末尾と、読んでいる途中でも開ける引き出しに置く。
 *
 * 前後の二作だけを並べていたころは、シリーズでない作品を読み終えると選ぶ物がほとんど
 * 無かった。読む順のある並びの続きを一番上に出し、その下で同じ作者や似たタグの作品を選べる。
 */
export function ReaderNextUp({ workId, authorPath, seriesPath, onOpen }: {
  workId: string;
  /** 作者の画面。取得元の作者が分からない作品では null。 */
  authorPath: string | null;
  /** シリーズの画面。取得元のシリーズが分からない作品では null。 */
  seriesPath: string | null;
  onOpen: (path: string) => void;
}) {
  const orders = useQuery({ queryKey: ["shelf-neighbors", workId], queryFn: () => shelfNeighbors(workId), staleTime: 60_000 }).data;
  const groups = useQuery({ queryKey: ["shelf-next-reads", workId], queryFn: () => shelfNextReads(workId), staleTime: 60_000 }).data;
  // 上の札があとから届いて下を押し下げないよう、両方そろってから出す。
  if (!orders || !groups) return null;
  // シリーズとコレクションで前後が同じ作品になったら、先の並びだけに出す。
  const shown = orders.filter((order, index) => !orders.slice(0, index).some((other) => other.next?.id === order.next?.id && other.previous?.id === order.previous?.id));
  const heading = (group: ShelfNextReads) => group.kind === "collection" ? `コレクション「${group.title}」` : group.kind === "author" ? `${group.title || "同じ作者"}の作品` : "タグが似ている作品";
  const more = (group: ShelfNextReads) => group.kind === "collection" ? `/collections/${group.collection}` : group.kind === "author" ? authorPath : null;
  return (
    <Box className="reader-next-up">
      {shown.map((order) => <OrderGroup key={order.id} order={order} path={order.kind === "series" ? seriesPath : `/collections/${order.id}`} onOpen={onOpen} />)}
      {groups.map((group) => <CandidateGroup key={`${group.kind}:${group.collection ?? ""}`} group={group} title={heading(group)} path={more(group)} onOpen={onOpen} />)}
    </Box>
  );
}
