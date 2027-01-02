import { Icons } from "./icons";
import type { PcWork } from "./pcApi";
import { useWatching, type WatchTarget } from "./watching";

/** 作品の画面に置く、更新監視の印。変えられない端末では、監視中のときだけ印を見せる。 */
export function WorkWatchButton({ work }: { work: PcWork }) {
  const { watching, busy, onToggle } = useWatching({ kind: "work", id: work.id, source: work.source, key: work.sourceId }, work);
  const label = `更新監視を${watching ? "オフ" : "オン"}にする`;
  if (!onToggle) return watching ? <span className="card-action" data-tone="watch" data-on="true" role="img" aria-label="更新監視中" title="更新監視中"><Icons.watch aria-hidden="true" /></span> : null;
  return <button type="button" className="card-action" data-tone="watch" data-on={watching || undefined} aria-pressed={watching} disabled={busy} aria-label={label} title={label} onClick={() => onToggle(!watching)}><Icons.watch aria-hidden="true" /></button>;
}

/** カードの「その他」に置く、作品の更新監視。変えられない端末では出さない。 */
export function WorkWatchItem({ work, onDone }: { work: PcWork; onDone: () => void }) {
  const { watching, busy, onToggle } = useWatching({ kind: "work", id: work.id, source: work.source, key: work.sourceId }, work);
  if (!onToggle) return null;
  return <button type="button" disabled={busy} onClick={() => { onDone(); onToggle(!watching); }}>{watching ? <Icons.pause aria-hidden="true" /> : <Icons.watch aria-hidden="true" />}更新監視を{watching ? "オフ" : "オン"}にする</button>;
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
