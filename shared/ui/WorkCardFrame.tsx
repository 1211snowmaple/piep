import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { fitSummaries, fitSummary } from "./fitSummary";

/** カードの中身。どの画面でも、どこに何を置くかは骨組みと `shared/design/work-card.css` が決める。 */
export interface WorkCardParts {
  cover: ReactNode;
  series?: ReactNode;
  title: ReactNode;
  author?: ReactNode;
  provider: ReactNode;
  /** 読む順のある並びの中の順。ほかの所に出ないので、状態の札と違って隠さない。 */
  order?: string;
  /** 作品の状態（未保存の改稿・読了・履歴）。大事な順に渡す。入りきらない物は後ろから隠れる。 */
  status?: ReactNode;
  /** 検索で一致した所。渡したカードは、紹介を削らずに高さを伸ばす。 */
  match?: ReactNode;
  summary?: ReactNode;
  /** 画像と添付の数。 */
  count?: ReactNode;
  tags?: ReactNode;
  facts: ReactNode;
  /** 読む・お気に入り・続きの操作の順。 */
  actions?: ReactNode;
  /** カード全体を覆う物（選ぶ印）。 */
  overlay?: ReactNode;
  /** 選ぶ間は中身を操作できなくする。 */
  inert?: boolean;
}

/** 幅が変わると並んだカードが一度に知らせてくるので、見張りは一つにして、まとめて測る。 */
let watcher: ResizeObserver | null = null;
function watchBody(element: HTMLElement): () => void {
  watcher ??= new ResizeObserver((entries) => fitSummaries(entries.map((entry) => entry.target as HTMLElement)));
  const current = watcher;
  current.observe(element);
  return () => current.unobserve(element);
}

function useFittedSummary(enabled: boolean) {
  const body = useRef<HTMLDivElement>(null);
  // 題や作者が変わっても残りの高さは変わるので、描き直すたびに測る。
  useLayoutEffect(() => { if (enabled && body.current) fitSummary(body.current); });
  useEffect(() => {
    const element = body.current;
    if (!enabled || !element || typeof ResizeObserver === "undefined") return;
    return watchBody(element);
  }, [enabled]);
  return body;
}

function Byline({ author, provider, order, status }: Pick<WorkCardParts, "author" | "provider" | "order" | "status">) {
  return <>
    {author}
    {author && <span className="work-card__identity-divider" aria-hidden="true" />}
    {provider}
    {order && <span className="work-card__mark work-card__order">{order}</span>}
    {status && <span className="work-card__status">{status}</span>}
  </>;
}

/** 表紙の横に題・作者・紹介・タグ、足元に事実と操作を置くカード。 */
export function WorkCardFrame({ cover, series, title, author, provider, order, status, match, summary, count, tags, facts, actions, overlay, inert }: WorkCardParts) {
  const body = useFittedSummary(Boolean(summary) && !match);
  const locked = { inert: inert || undefined, "aria-hidden": inert || undefined };
  return (
    <div className="work-card__inner" data-grow={match ? true : undefined}>
      <div className="work-card__cover-rail">{cover}</div>
      <div className="work-card__body" ref={body} {...locked}>
        <div className="work-card__heading" data-series={series ? true : undefined}>{series}{title}</div>
        <div className="work-card__identity"><Byline author={author} provider={provider} order={order} status={status} /></div>
        {summary && <div className="work-card__summary" data-summary data-lines={match ? undefined : "0"}>{summary}</div>}
        {match && <div className="work-card__match">{match}</div>}
        {(count || tags) && <div className="work-card__tagslot">{count}{tags}</div>}
      </div>
      <div className="work-card__footer" {...locked}>
        <div className="work-card__facts">{facts}</div>
        {actions}
      </div>
      {overlay}
    </div>
  );
}

/** 一覧の一行。部品はカードと同じで、横に長い面に合わせて並べる。 */
export function WorkRowFrame({ cover, series, title, author, provider, status, match, summary, count, tags, facts, actions, overlay, inert }: WorkCardParts) {
  const locked = { inert: inert || undefined, "aria-hidden": inert || undefined };
  return (
    <div className="work-row__grid">
      <div className="work-row__cover">{cover}{overlay}</div>
      <div className="work-row__main" {...locked}>
        <div className="work-row__heading">{title}{status && <span className="work-card__status">{status}</span>}</div>
        <div className="work-row__identity">
          <div className="work-row__byline"><Byline author={author} provider={provider} /></div>
          {series && <div className="work-row__series-slot">{series}</div>}
          {summary && <div className="work-row__summary">{summary}</div>}
        </div>
        {match && <div className="work-row__match">{match}</div>}
      </div>
      <div className="work-row__footer">
        <div className="work-row__tags" {...locked}>{count}{tags}</div>
        <div className="work-row__facts" {...locked}>{facts}</div>
        <div className="work-row__actions">{actions}</div>
      </div>
    </div>
  );
}
