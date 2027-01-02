import { useEffect, useRef, type ReactNode } from "react";
import { formatFreshness, formatNumber } from "@shared/format";
import { continueLabel } from "@shared/nextReads";
import { checkResult } from "@shared/updatePlan";
import { showNotice } from "./editNotice";
import { Icons } from "./icons";
import { pcErrorMessage, type PcGroupReading, type PcWork } from "./pcApi";
import { cachedShelf, localReadingTime } from "./localReading";
import { readingPercent } from "./workText";
import { useUpdateCheck } from "./useSaveRequests";

/** シリーズと順序付きコレクションの頭の下段。どこまで読んだかと、続きへの入口。並びと言葉はデスクトップ版と同じ。 */
export function GroupContinue({ reading, unit, onRead, children }: { reading: PcGroupReading | null | undefined; unit: "話" | "作品"; onRead: (work: PcWork) => void; /** 続きを読むの手前に並べる操作。 */ children?: ReactNode }) {
  const next = reading?.next ?? null;
  const started = next !== null && (next.readAt !== null || localReadingTime(next.work) > 0);
  const local = next && cachedShelf().find((item) => item.work.id === next.work.id);
  const percent = local ? readingPercent(local.progress) : null;
  return <div className="group-continue">
    {reading && reading.total > 0 && <p className="group-continue-text"><span>読了 <b>{formatNumber(reading.finished)}</b> / {formatNumber(reading.total)}{unit}</span>{next && <span className="group-continue-title">{next.work.title}</span>}{started && <span>{[percent !== null && `${percent}%`, next?.readAt && formatFreshness(next.readAt)].filter(Boolean).join("・")}</span>}</p>}
    <div className="group-continue-actions">
      {children}
      {next && <button type="button" className="primary-button group-continue-read" onClick={() => onRead(next.work)}><Icons.read aria-hidden="true" />{continueLabel(started, reading!.finished)}</button>}
    </div>
  </div>;
}

/** 監視に関わらず、この作者かシリーズの新作だけをサーバーに確かめてもらう。頼めない端末には出さない。 */
export function CheckTargetButton({ kind, source, sourceKey, name }: { kind: "author" | "series"; source: string; sourceKey: string; name: string }) {
  const { shelf, data, ask } = useUpdateCheck();
  const asked = useRef(false);
  const run = data?.last?.runs[0];
  useEffect(() => {
    if (!asked.current || !data || data.checking) return;
    asked.current = false;
    if (run?.target === name) showNotice(checkResult(run), run.status !== "completed" || run.errors > 0);
  }, [data, name, run]);
  if (!shelf || !data?.allowed || !data.sources.includes(source)) return null;
  const start = async () => {
    try { await ask("pc_start_update_check", { newWorksOnly: true, target: { kind, source, sourceKey } }); asked.current = true; }
    catch (error) { showNotice(pcErrorMessage(error)); }
  };
  const label = data.checking ? "確認中" : "新作を確認";
  return <button type="button" className="corner-action" disabled={data.checking} aria-label={label} title={label} onClick={() => void start()}><Icons.checkNow aria-hidden="true" /></button>;
}
