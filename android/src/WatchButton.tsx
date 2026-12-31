import { Icons } from "./icons";
import type { PcWork } from "./pcApi";
import { useWatching, type WatchTarget } from "./watching";

/** 作品の更新監視の印。デスクトップ版のカードと同じ絵と青で、付け外しできない端末では付いているときだけ出す。 */
export function WorkWatchButton({ work, className, readOnly = false, named = false }: { work: PcWork; className: string; readOnly?: boolean; /** 印の下に名前を出す。 */ named?: boolean }) {
  const { watching, busy, onToggle } = useWatching({ kind: "work", id: work.id, source: work.source, key: work.sourceId }, work);
  if (readOnly) return null;
  const name = named && <small aria-hidden="true">{watching ? "監視中" : "更新監視"}</small>;
  if (!onToggle) return watching ? <span className={className} data-tone="watch" data-on="true" role="img" aria-label="更新監視中" title="更新監視中"><Icons.watch aria-hidden="true" />{name}</span> : null;
  const label = watching ? "更新監視をオフにする" : "更新監視をオンにする";
  return <button type="button" className={className} data-tone="watch" data-on={watching || undefined} aria-pressed={watching} disabled={busy} aria-label={label} title={label} onClick={() => onToggle(!watching)}><Icons.watch aria-hidden="true" />{name}</button>;
}

/** 作者・シリーズの更新監視。今の状態を字で出す。一覧（`mark`）では、作品のカードと同じ印だけにする。 */
export function TargetWatchButton({ target, watching: remote, readSequence, mark, name }: { target: Exclude<WatchTarget, { kind: "work" }>; watching: boolean; readSequence?: number; mark?: boolean; /** 印だけの時の、読み上げる相手。 */ name?: string }) {
  const { watching, busy, onToggle } = useWatching(target, { watching: remote, readSequence });
  if (mark) {
    const label = `${name ?? ""}の更新監視を${watching ? "オフ" : "オン"}にする`;
    if (!onToggle) return watching ? <span className="card-action" data-tone="watch" data-on="true" role="img" aria-label="更新監視中" title="更新監視中"><Icons.watch aria-hidden="true" /></span> : null;
    return <button type="button" className="card-action" data-tone="watch" data-on={watching || undefined} aria-pressed={watching} disabled={busy} aria-label={label} title={label} onClick={() => onToggle(!watching)}><Icons.watch aria-hidden="true" /></button>;
  }
  if (!onToggle) return watching ? <span className="watch-state" data-on="true"><Icons.watch aria-hidden="true" />監視中</span> : null;
  return <button type="button" className="watch-state" data-on={watching || undefined} aria-pressed={watching} disabled={busy} title={watching ? "更新監視をオフにする" : "更新監視をオンにする"} onClick={() => onToggle(!watching)}><Icons.watch aria-hidden="true" />{watching ? "監視中" : "更新監視"}</button>;
}
