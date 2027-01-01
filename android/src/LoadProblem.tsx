import { pcErrorMessage } from "./pcApi";

/** 読み込めなかった知らせと、やり直す口。`title` を渡すと、一覧の代わりに出す空の枠になる。 */
export function LoadProblem({ error, title, busy, onRetry }: { error: unknown; title?: string; busy: boolean; onRetry: () => void }) {
  const retry = <button type="button" className="secondary-button" disabled={busy} onClick={onRetry}>{busy ? "読み込み中…" : "再試行"}</button>;
  if (title) return <section className="empty-card"><h2>{title}</h2><p role="alert">{pcErrorMessage(error)}</p>{retry}</section>;
  return <div className="inline-alert load-problem"><span role="alert">{pcErrorMessage(error)}</span>{retry}</div>;
}
