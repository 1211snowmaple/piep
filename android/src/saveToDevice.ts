import { useEffect, useRef, useState } from "react";
import { showNotice } from "./editNotice";
import { pcErrorMessage, saveOfflineWork, type PcWork } from "./pcApi";
import { useSavingWorks } from "./savingWorks";

/**
 * 一作品を端末に保存する。挿絵の多い作品は分単位でかかり、その間に画面を移れる。
 * 保存中の印はどの画面でも同じ物を見せ、失敗は、始めた画面がもう無ければ全体の知らせに出す。
 */
export function useSaveToDevice(work: Pick<PcWork, "id" | "title">, onSaved: (() => void) | undefined) {
  const saving = useSavingWorks().has(work.id);
  const [result, setResult] = useState<{ workId: string; problem: string | null } | null>(null);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);

  const save = async () => {
    setResult(null);
    try {
      await saveOfflineWork(work.id);
      setResult({ workId: work.id, problem: null });
      onSaved?.();
    } catch (error) {
      const problem = pcErrorMessage(error);
      if (shown.current) setResult({ workId: work.id, problem });
      else showNotice(`「${work.title}」を端末に保存できませんでした。${problem}`);
    }
  };
  // 同じ画面のまま別の作品へ移ったら、前の作品の結果は見せない。
  const current = result?.workId === work.id ? result : null;
  return { saving, saved: current !== null && current.problem === null, problem: current?.problem ?? null, save, dismiss: () => setResult(null) };
}
