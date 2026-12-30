import type { ReactNode } from "react";
import { Button, Card, Text, Title } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useAppNavigate } from "@/app/router";
import { WorkCard } from "@/components/WorkCard";
import { shelfEntry } from "@/features/library/shelf";
import { runSingleCheck } from "@/features/updates/startSingleCheck";
import { Icons, IconSize } from "@/lib/icons";
import { formatNumber } from "@/lib/format";
import { shelfNeighbors, shelfNextReads, type ShelfNeighbors, type ShelfNextReads, type ShelfWork } from "@/services/shelfApi";

export function useWorkOrders(workId: string) {
  return useQuery({ queryKey: ["shelf-neighbors", workId], queryFn: () => shelfNeighbors(workId), staleTime: 60_000 });
}

/** 一つのまとまりで並べる数。二列の一覧で一段か二段に収まる。 */
const PAIR = 2;
const SIMILAR = 4;

function Section({ title, note, path, children, wide }: { title: string; note?: string; path: string | null; children: ReactNode; wide?: boolean }) {
  const navigate = useAppNavigate();
  return (
    <section className="work-related__section" data-wide={wide || undefined} aria-label={title}>
      <div className="work-related__heading">
        <Title order={2}>{title}</Title>
        {note && <Text component="span" size="sm" c="dimmed">{note}</Text>}
        {path && <Button className="work-related__more" size="xs" variant="subtle" color="gray" rightSection={<Icons.next size={IconSize.inline} />} aria-label={`${title}をすべて表示`} onClick={() => navigate(path)}>すべて表示</Button>}
      </div>
      <div className="work-related__grid">{children}</div>
    </section>
  );
}

/** 前後の話。次の話が棚に無ければ、その場所で続きを確かめられる。 */
function Order({ order, work, readOnly }: { order: ShelfNeighbors; work: ShelfWork; readOnly: boolean }) {
  const navigate = useAppNavigate();
  const series = order.kind === "series";
  const path = series
    ? work.seriesKey && `/series/${encodeURIComponent(work.provider)}/${encodeURIComponent(work.seriesKey)}`
    : `/collections/${order.id}`;
  return (
    <Section title={series ? "前後の話" : `コレクション「${order.title}」の前後`} note={`${formatNumber(order.position)} / ${formatNumber(order.total)}`} path={path || null}>
      {order.previous && <WorkCard work={shelfEntry(order.previous)} lead={series ? "前の話" : "前"} />}
      {order.next
        ? <WorkCard work={shelfEntry(order.next)} lead={series ? "次の話" : "次"} />
        : (
          <Card className="work-related__end">
            <Text fw={700}>保存済みの分ではここまでです</Text>
            {series && work.seriesKey && (
              <Button
                variant="default"
                leftSection={<Icons.checkNow size={IconSize.menu} />}
                disabled={readOnly}
                onClick={() => { void runSingleCheck({ kind: "series", source: work.provider, sourceKey: work.seriesKey!, label: order.title || work.title }, () => navigate("/updates")); }}
              >
                続きを確認
              </Button>
            )}
          </Card>
        )}
    </Section>
  );
}

function groupTitle(group: ShelfNextReads): string {
  if (group.kind === "collection") return `コレクション「${group.title}」`;
  return group.kind === "author" ? "同じ作者の作品" : "タグが似ている作品";
}

/**
 * 概要の下に並べる、前後の話と近い作品。棚と同じカードで描く。
 *
 * 読む画面の末尾（`ReaderNextUp`）と同じ問い合わせを使い、出す順もそろえる。
 */
export function WorkRelated({ work, readOnly }: { work: ShelfWork; readOnly: boolean }) {
  const orders = useWorkOrders(work.id).data;
  const groups = useQuery({ queryKey: ["shelf-next-reads", work.id], queryFn: () => shelfNextReads(work.id), staleTime: 60_000 }).data;
  // 上のまとまりがあとから届いて下を押し下げないよう、両方そろってから出す。
  if (!orders || !groups) return null;
  // シリーズとコレクションで前後が同じ作品になったら、先の並びだけに出す。
  const shown = orders.filter((order, index) => !orders.slice(0, index).some((other) => other.next?.id === order.next?.id && other.previous?.id === order.previous?.id));
  if (!shown.length && !groups.length) return null;
  // 広い窓では二つずつ横に並ぶ。似た作品は、隣が空くときだけ横いっぱいに広げない。
  const similarWide = (shown.length + groups.filter((group) => group.kind !== "similar").length) % 2 === 0;
  const authorPath = work.authorKey ? `/people/${encodeURIComponent(work.provider)}/${encodeURIComponent(work.authorKey)}` : null;
  return (
    <div className="work-related">
      {shown.map((order) => <Order key={order.id} order={order} work={work} readOnly={readOnly} />)}
      {groups.map((group) => {
        const similar = group.kind === "similar";
        return (
          <Section key={`${group.kind}:${group.collection ?? ""}`} title={groupTitle(group)} wide={similar && similarWide} path={group.kind === "collection" ? `/collections/${group.collection}` : group.kind === "author" ? authorPath : null}>
            {group.works.slice(0, similar ? SIMILAR : PAIR).map((card) => <WorkCard key={card.id} work={shelfEntry(card)} />)}
          </Section>
        );
      })}
    </div>
  );
}
