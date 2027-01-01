import { formatNumber } from "@shared/format";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useAppNavigation } from "./appHistory";
import { startBulkSave, useBulkSave } from "./bulkSave";
import { CollectSheet } from "./CollectSheet";
import { showNotice } from "./editNotice";
import { favoriteWorks } from "./favorites";
import { Icons } from "./icons";
import { forgetReading } from "./recentReading";
import { deleteOfflineWork, pcErrorMessage, type PcWork } from "./pcApi";
import { Sheet } from "./Sheet";
import { connectedShelf } from "./shelf";
import { useSavePermission, watchWorks } from "./watching";

/** 一度に選べる作品の数。サーバーが一度に受け取る数（`MAX_WORK_KEYS`）を越えない。 */
export const MAX_SELECTED = 300;

const count = (value: number) => formatNumber(value);

/**
 * 作品の複数選択。デスクトップ版と同じく作品ごと憶えるので、絞り込みを変えても選んだまま残る。
 */
export function useWorkSelection() {
  const [active, setActive] = useState(false);
  const [works, setWorks] = useState<PcWork[]>([]);
  const ids = useMemo(() => new Set(works.map((work) => work.id)), [works]);
  const toggle = useCallback((work: PcWork) => setWorks((current) => {
    if (current.some((item) => item.id === work.id)) return current.filter((item) => item.id !== work.id);
    if (current.length >= MAX_SELECTED) { showNotice(`一度に選べるのは${count(MAX_SELECTED)}作品までです`); return current; }
    return [...current, work];
  }), []);
  const add = useCallback((more: PcWork[]) => setWorks((current) => [...new Map([...current, ...more].map((work) => [work.id, work])).values()].slice(0, MAX_SELECTED)), []);
  const clear = useCallback(() => setWorks([]), []);
  const start = useCallback(() => setActive(true), []);
  const leave = useCallback(() => { setActive(false); setWorks([]); }, []);
  return { active, works, ids, toggle, add, clear, start, leave };
}

export type WorkSelection = ReturnType<typeof useWorkSelection>;

/** 選んだ作品のうち、端末に保存してあるものを消す。残りは続け、消せなかった数を知らせる。 */
export async function deleteSavedWorks(works: PcWork[]): Promise<void> {
  let failed = 0;
  let problem = "";
  for (const work of works) {
    try { await deleteOfflineWork(work); } catch (error) { failed += 1; problem ||= pcErrorMessage(error); }
  }
  if (!failed) showNotice(`${count(works.length)}作品を端末から削除しました`, false);
  else showNotice(failed === works.length ? problem : `${count(failed)}作品を端末から削除できませんでした`);
}

/** カードに渡す、選ぶための口。選んでいない間は渡さない。 */
export const selectionOf = (selection: WorkSelection | undefined, work: PcWork) => selection?.active
  ? { on: selection.ids.has(work.id), onToggle: () => selection.toggle(work) }
  : undefined;

export function SelectButton({ selection }: { selection: WorkSelection }) {
  return <button type="button" className="select-start" aria-pressed={selection.active} onClick={selection.active ? selection.leave : selection.start}>{selection.active ? "選択をやめる" : "選択"}</button>;
}

type BackWindow = Window & { piepAndroidSortBack?: () => boolean };

/**
 * 選択中の操作の帯。画面の下に重ね、一覧は動かさない。
 * `items` は表示中の作品、`more` は続きを読んで先頭から選ぶ口（続きがあるときだけ渡す）。
 */
export function SelectionBar({ selection, items, more, total = null, onSaved, savedIds, onDeleteSaved, reading = false }: {
  selection: WorkSelection;
  items: PcWork[];
  more?: (limit: number) => Promise<PcWork[]>;
  /** 並び全体の数（おおよそ）。 */
  total?: number | null;
  onSaved?: () => void;
  savedIds?: ReadonlySet<string>;
  /** 端末の保存を消す口。端末内の一覧ではこれだけを出す。 */
  onDeleteSaved?: (works: PcWork[]) => Promise<void>;
  /** 読みかけの一覧。「読みかけから外す」を出す。 */
  reading?: boolean;
}) {
  const { active, works, ids, leave } = selection;
  const navigation = useAppNavigation();
  const queryClient = useQueryClient();
  const canWatch = useSavePermission();
  const saving = useBulkSave() !== null;
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState<"collect" | "more" | "delete" | null>(null);
  const quit = useRef(leave);
  quit.current = leave;

  useEffect(() => {
    if (!active) return;
    // 戻る・Escape では、画面を移る前に選択をやめる。上に面が開いている間は、その面が先に受け取る。
    const backWindow = window as BackWindow;
    const outer = backWindow.piepAndroidSortBack;
    const back = () => { quit.current(); return true; };
    backWindow.piepAndroidSortBack = back;
    const keys = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); quit.current(); } };
    window.addEventListener("keydown", keys);
    document.documentElement.dataset.selecting = "true";
    return () => {
      if (backWindow.piepAndroidSortBack === back) { if (outer) backWindow.piepAndroidSortBack = outer; else delete backWindow.piepAndroidSortBack; }
      window.removeEventListener("keydown", keys);
      delete document.documentElement.dataset.selecting;
    };
  }, [active]);

  if (!active) return null;
  const chosen = works.length;
  const none = chosen === 0 || busy;
  const allShown = items.length > 0 && items.slice(0, MAX_SELECTED).every((work) => ids.has(work.id));
  const canMore = more !== undefined && items.length < MAX_SELECTED && chosen < MAX_SELECTED;

  const run = async (work: () => Promise<string | null>) => {
    setBusy(true);
    try {
      const done = await work();
      if (done) showNotice(done, false);
      leave();
    } finally { setBusy(false); setSheet(null); }
  };
  const selectMore = async () => {
    setBusy(true);
    try { selection.add(await more!(MAX_SELECTED)); } finally { setBusy(false); }
  };
  const edit = (change: typeof favoriteWorks | typeof watchWorks, next: boolean) => {
    const shelf = connectedShelf();
    if (shelf) void run(() => change(shelf, works, next, queryClient));
  };

  const pick = !allShown
    ? { label: `表示中の${count(Math.min(items.length, MAX_SELECTED))}作品を選択`, run: () => selection.add(items) }
    : canMore ? { label: total !== null && total <= MAX_SELECTED ? "すべて選択" : `先頭の${count(MAX_SELECTED)}作品を選択`, run: () => { void selectMore(); } }
      : { label: "すべて解除", run: selection.clear };
  const stored = savedIds ? works.filter((work) => savedIds.has(work.id)) : [];
  const deleteLabel = `${count(onSaved ? stored.length : chosen)}作品を端末から削除`;

  return <>{createPortal(<section className="selection-bar" role="region" aria-label="選択した作品の操作">
    <div className="selection-head">
      <button type="button" className="icon-button" aria-label="選択をやめる" onClick={leave}><Icons.cancel aria-hidden="true" /></button>
      <strong role="status">{chosen ? `${count(chosen)}作品を選択中` : "作品を選択"}</strong>
      {items.length > 0 && <button type="button" className="selection-pick" disabled={busy} onClick={pick.run}>{busy && !sheet ? "読み込み中…" : pick.label}</button>}
    </div>
    {onSaved ? <div className="selection-actions">
      <button type="button" disabled={none || saving} title={saving ? "端末への保存が終わるまで待ってください" : undefined} onClick={() => { void startBulkSave(works, onSaved); leave(); }}><Icons.saveOffline aria-hidden="true" />端末に保存</button>
      {navigation.canWriteFavorites && <button type="button" disabled={none} onClick={() => setSheet("collect")}><Icons.collection aria-hidden="true" />コレクション</button>}
      {navigation.canWriteFavorites && <button type="button" disabled={none} onClick={() => edit(favoriteWorks, true)}><Icons.favorite aria-hidden="true" />お気に入り</button>}
      <button type="button" disabled={none || !(canWatch || reading || stored.length)} onClick={() => setSheet("more")}><Icons.more aria-hidden="true" />その他</button>
    </div>
      : <div className="selection-delete"><button type="button" className="danger-button" disabled={none} onClick={() => setSheet("delete")}>{chosen ? deleteLabel : "端末から削除"}</button></div>}
  </section>, document.body)}
    {sheet === "collect" && <CollectSheet works={works} onAdded={leave} onClose={() => setSheet(null)} />}
    {sheet === "more" && <Sheet title={`${count(chosen)}作品の操作`} className="selection-more" onClose={() => setSheet(null)}>
      {canWatch && <button type="button" disabled={busy} onClick={() => edit(watchWorks, true)}><Icons.watch aria-hidden="true" />更新監視をオンにする</button>}
      {canWatch && <button type="button" disabled={busy} onClick={() => edit(watchWorks, false)}><Icons.pause aria-hidden="true" />更新監視をオフにする</button>}
      {reading && <button type="button" disabled={busy} onClick={() => void run(async () => { await forgetReading(works); return `${count(chosen)}作品を読みかけから外しました`; })}><Icons.hide aria-hidden="true" />読みかけから外す</button>}
      {onDeleteSaved && stored.length > 0 && <button type="button" data-tone="danger" disabled={busy} onClick={() => setSheet("delete")}><Icons.delete aria-hidden="true" />端末から削除（{count(stored.length)}作品）</button>}
    </Sheet>}
    {sheet === "delete" && onDeleteSaved && <Sheet title="端末から削除" className="selection-more" onClose={() => setSheet(null)} footer={<>
      <button type="button" className="secondary-button" onClick={() => setSheet(null)}>キャンセル</button>
      <button type="button" className="danger-button" disabled={busy} onClick={() => void run(async () => { await onDeleteSaved(onSaved ? stored : works); return null; })}>{busy ? "削除中…" : deleteLabel}</button>
    </>}>
      <p className="message">端末に保存したデータだけを削除します。サーバーのライブラリの作品と、読んだ位置は残ります。</p>
    </Sheet>}
  </>;
}
