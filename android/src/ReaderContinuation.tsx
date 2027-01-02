import { MoreLink } from "@shared/ui/MoreLink";
import { formatNumber } from "@shared/format";
import { candidatesAt, CANDIDATES_SHOWN, distinctOrders } from "@shared/nextReads";
import { splitSeriesTitle } from "@shared/workTitle";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { homePage, useAppNavigation } from "./appHistory";
import { Icons } from "./icons";
import { hasLocalPosition, localFinished } from "./localReading";
import { defaultPcSearch, getPcNextReads, listOfflineWorks, sameReadingScope, sameWork, type OfflineWork, type PcNextReads, type PcWork } from "./pcApi";
import { useReadingOrder } from "./readingOrder";
import { connectedShelf, connectedShelfKey } from "./shelf";
import { WorkThumbnail } from "./WorkThumbnail";

/** 案内があるときは、案内の手前までを本文の末尾とする。 */
export function readerContentEnd(viewport: HTMLElement): number {
  const continuation = viewport.firstElementChild?.lastElementChild;
  const end = continuation?.classList.contains("reader-continuation")
    ? viewport.scrollTop + continuation.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    : viewport.scrollHeight;
  return Math.max(0, end - viewport.clientHeight);
}

const length = (work: PcWork) => work.textLength > 0 ? `${formatNumber(work.textLength)}字` : null;

interface Neighbor { work: PcWork; saved?: OfflineWork; onOpen: () => void }

/** 前後の一話。前と次は同じ大きさの札にする。見出しに出したシリーズ名は題で繰り返さない。 */
function NeighborWork({ side, series, work, saved, onOpen }: Neighbor & { side: "previous" | "next"; series: string }) {
  return <button type="button" className={`reader-neighbor reader-neighbor--${side}`} onClick={onOpen}>
    <WorkThumbnail work={work} offline={Boolean(saved)} snapshotGeneration={saved?.savedAtMs} />
    <span className="reader-next-text">
      <small>{side === "previous" && <Icons.previous aria-hidden="true" />}{side === "next" ? "次の話" : "前の話"}{side === "next" && <Icons.next aria-hidden="true" />}</small>
      <strong title={work.title}>{splitSeriesTitle(work.title, series).rest}</strong>
      <span>{hasLocalPosition(work) ? "読書中・続きから" : length(work)}</span>
    </span>
  </button>;
}

/** 読む順のある並びの、前と次。広ければ左右に、狭ければ次を上にして並べる。 */
function OrderGroup({ title, note, onAll, previous, next }: { title: string; note?: string; onAll?: () => void; previous: Neighbor | null; next: Neighbor | null }) {
  return <section className="reader-order" aria-label={title}>
    <Heading title={title} note={note} onAll={onAll} />
    <div className="reader-order-pair">
      {previous && <NeighborWork side="previous" series={title} {...previous} />}
      {next ? <NeighborWork side="next" series={title} {...next} /> : <p className="reader-order-end">保存済みの分ではここまでです</p>}
    </div>
  </section>;
}

function Candidate({ work, saved, showAuthor, sharedTags = [], onOpen }: { work: PcWork; saved?: OfflineWork; showAuthor: boolean; sharedTags?: string[]; onOpen: () => void }) {
  const facts = [showAuthor ? work.authorName : null, hasLocalPosition(work) ? "読書中" : length(work)].filter(Boolean).join("・");
  return <button type="button" className="reader-candidate" onClick={onOpen}>
    <WorkThumbnail work={work} offline={Boolean(saved)} snapshotGeneration={saved?.savedAtMs} />
    <span className="reader-next-text"><strong>{work.title}</strong><span>{facts}</span>{sharedTags.length > 0 && <span>共通：{sharedTags.join("、")}</span>}</span>
  </button>;
}

function Heading({ title, note, onAll, onTurn }: { title: string; note?: string; onAll?: () => void; onTurn?: () => void }) {
  return <div className="reader-continuation-heading"><h2>{title}{note && <small>{note}</small>}</h2>{onTurn && <button type="button" aria-label={`${title}のほかの候補`} onClick={onTurn}>ほかの候補</button>}{onAll && <MoreLink aria-label={`${title}をすべて表示`} onClick={onAll}>すべて表示</MoreLink>}</div>;
}

/** 候補の一つのまとまり。多いときは同じ場所で入れ替え、下の物を動かさない。 */
function CandidateGroup({ group, title, onAll, onRead }: { group: PcNextReads; title: string; onAll?: () => void; onRead: (work: PcWork) => void }) {
  const [turn, setTurn] = useState(0);
  return <section aria-label={title}>
    <Heading title={title} onAll={onAll} onTurn={group.works.length > CANDIDATES_SHOWN ? () => setTurn((value) => value + 1) : undefined} />
    <div className="reader-candidates">{candidatesAt(group.works, turn).map(({ work, sharedTags }) => <Candidate key={work.id} work={work} showAuthor={group.kind !== "author"} sharedTags={group.kind === "similar" ? sharedTags : []} onOpen={() => onRead(work)} />)}</div>
  </section>;
}

interface ContinuationProps {
  work: PcWork;
  /** 候補が無いと分かったときに出す物。本文の末尾では何も出さない。 */
  empty?: ReactNode;
}

/** 棚につながっているときの案内。続きの話を一番上に出し、その下で同じ作者や似たタグの作品を選べる。 */
function ShelfContinuation({ work, empty }: ContinuationProps) {
  const navigation = useAppNavigation();
  const orders = useReadingOrder(work, true);
  // シリーズとコレクションで前後が同じ作品になったら、先の並びだけに出す。
  const shown = distinctOrders(orders);
  const found = useQuery({ queryKey: ["work-next-reads", work.id, connectedShelfKey()], queryFn: () => getPcNextReads(work.id) });
  const groups = found.data ?? [];
  const { seriesId, authorId } = work;
  if (!shown.length && !groups.length) return found.isPending ? null : empty;
  // 同じ名前のコレクションがあることもある。シリーズの並びはコレクションの後に来る。
  const series = shown.map((order) => order.title).lastIndexOf(work.seriesTitle ?? "");
  const read = (chosen: PcWork) => navigation.push({ reader: { kind: "online", work: chosen, opening: "body" } });
  const heading = (group: PcNextReads) => group.kind === "collection" ? `コレクション「${group.title}」` : group.kind === "author" ? `${group.title || "同じ作者"}の作品` : "タグが似ている作品";
  const all = (group: PcNextReads) => group.collection
    ? () => navigation.push({ page: { ...homePage, criteria: defaultPcSearch, tab: "collections", collectionId: group.collection }, reader: null })
    : group.kind === "author" && authorId ? () => navigation.openEntity("person", work.source, authorId, work.authorName) : undefined;
  return <section className="reader-continuation" aria-label="次に読む作品">
    {shown.map((order, index) => <OrderGroup
      key={index}
      title={order.title}
      note={`${order.position} / ${order.total}`}
      onAll={seriesId && index === series ? () => navigation.openEntity("series", work.source, seriesId, order.title) : undefined}
      previous={order.previous && { work: order.previous, onOpen: () => read(order.previous!) }}
      next={order.next && { work: order.next, onOpen: () => read(order.next!) }}
    />)}
    {groups.map((group) => <CandidateGroup key={`${group.kind}:${group.collection ?? ""}`} group={group} title={heading(group)} onAll={all(group)} onRead={read} />)}
  </section>;
}

type SavedNeighbor = { work: OfflineWork; title: string; order: number };

/** 端末に保存した同じシリーズの、いちばん近い前後の話。話数は保存したときのもの。 */
export function savedNeighborInSeries(work: PcWork, saved: readonly OfflineWork[], side: "next" | "previous"): SavedNeighbor | null {
  const direction = side === "next" ? 1 : -1;
  const current = saved.find((item) => sameWork(item.work, work));
  let best: { found: SavedNeighbor; distance: number } | null = null;
  for (const here of current?.series ?? []) {
    if (here.contentOrder === null) continue;
    for (const item of saved) {
      const order = item.series?.find((entry) => entry.source === here.source && entry.key === here.key)?.contentOrder;
      if (order == null) continue;
      const distance = (order - here.contentOrder) * direction;
      if (distance > 0 && (!best || distance < best.distance)) best = { found: { work: item, title: here.title, order }, distance };
    }
  }
  return best?.found ?? null;
}

/** つながっていないときの案内。端末に保存した作品だけから選ぶ。 */
function SavedContinuation({ work, empty }: ContinuationProps) {
  const navigation = useAppNavigation();
  const listed = useQuery({ queryKey: ["offline-works", "continuation"], queryFn: listOfflineWorks });
  const saved = listed.data ?? [];
  const next = savedNeighborInSeries(work, saved, "next");
  const previous = savedNeighborInSeries(work, saved, "previous");
  const others = saved.filter((item) => !sameWork(item.work, work) && item !== next?.work && item !== previous?.work && !localFinished(item.work));
  const byAuthor = others.filter((item) => work.authorId && item.work.source === work.source && item.work.authorId === work.authorId);
  const picked = [...byAuthor, ...others.filter((item) => !byAuthor.includes(item))].slice(0, CANDIDATES_SHOWN);
  if (!next && !previous && !picked.length) return listed.isPending ? null : empty;
  const read = (chosen: OfflineWork) => navigation.push({ reader: { kind: "offline", work: chosen, opening: "body" } });
  return <section className="reader-continuation" aria-label="次に読む作品">
    {(next || previous) && <OrderGroup
      title={(next ?? previous)!.title}
      previous={previous && { work: previous.work.work, saved: previous.work, onOpen: () => read(previous.work) }}
      next={next && { work: next.work.work, saved: next.work, onOpen: () => read(next.work) }}
    />}
    {picked.length > 0 && <section aria-label="端末に保存した作品">
      <Heading title="端末に保存した作品" />
      <div className="reader-candidates">{picked.map((item) => <Candidate key={item.work.id} work={item.work} saved={item} showAuthor onOpen={() => read(item)} />)}</div>
    </section>}
  </section>;
}

/** 次に読む作品。本文の末尾と、読んでいる途中でも開ける面（`ReaderNextSheet`）に置く。 */
export function ReaderContinuation({ work, empty }: ContinuationProps) {
  const navigation = useAppNavigation();
  const shelf = connectedShelf();
  return navigation.canBrowseServer && shelf && sameReadingScope(work.readingScope, shelf)
    ? <ShelfContinuation work={work} empty={empty} />
    : <SavedContinuation work={work} empty={empty} />;
}
