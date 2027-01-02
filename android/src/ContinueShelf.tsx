import { MoreLink } from "@shared/ui/MoreLink";
import type { PcWork } from "./pcApi";
import { WorkThumbnail } from "./WorkThumbnail";
import type { ReadingEntry } from "./readingWorks";
import { Icons } from "./icons";
import { formatFreshness } from "@shared/format";
import { splitSeriesTitle } from "@shared/workTitle";

/**
 * 本棚の頭に置く「読書中」の列。デスクトップ版のホームと同じカードで、題名と進み具合が読める。
 * 一枚を画面より少し狭くして隣を覗かせ、横に送れば残りも見られる。すべては右端から棚へ移る。
 */
export function ContinueShelf({ items, onOpen, onAll }: { items: ReadingEntry[]; onOpen: (work: PcWork) => void; onAll: () => void }) {
  if (!items.length) return null;
  return <section className="continue-shelf" aria-label="読書中">
    <div className="continue-heading"><h2>読書中</h2><MoreLink aria-label="読書中の作品をすべて表示" onClick={onAll}>すべて表示</MoreLink></div>
    <div className="continue-row">{items.slice(0, 12).map(({ id, work, at, state }) => {
      if (!work) return <span className="continue-card continue-card--waiting" key={id} aria-hidden="true" />;
      // ほかの端末で読んだ物は、どこまで読んだかが開くまで分からない。割合を作らない。
      const percent = typeof state === "number" ? state : null;
      const { lead, rest } = splitSeriesTitle(work.title, work.seriesTitle);
      return <button type="button" className="continue-card" key={work.id} aria-label={`${work.title}の続きを読む${percent === null ? "" : `（${percent}%）`}`} onClick={() => onOpen(work)}>
        <WorkThumbnail work={work} />
        <span className="continue-card__body">
          <small className="continue-card__lead">{lead ? work.seriesTitle : work.authorName}</small>
          <strong className="continue-card__title">{rest}</strong>
          <span className="continue-progress" data-unknown={percent === null || undefined} aria-hidden="true"><span style={{ width: `${percent ?? 0}%` }} /></span>
          <span className="continue-card__foot"><small>{[percent !== null && `${percent}%`, formatFreshness(new Date(at).toISOString())].filter(Boolean).join("・")}</small><span className="continue-card__go"><Icons.read aria-hidden="true" />続きを読む</span></span>
        </span>
      </button>;
    })}</div>
  </section>;
}
