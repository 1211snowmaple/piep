import { useState } from "react";
import { DEFAULT_LIST_READ_OPTIONS, MAX_LIST_INTERVAL_SECONDS, MAX_LIST_PAGE_NUMBER, MAX_LIST_PAGES, MIN_LIST_INTERVAL_SECONDS, normalizeListReadOptions, type ListReadOptions } from "@shared/pageListReader";
import { Sheet } from "./Sheet";
import { SettingChoice } from "./SettingRows";

const KEY = "piep.android.save.list-range";

export function loadListRange(): ListReadOptions {
  try { return normalizeListReadOptions(JSON.parse(window.localStorage.getItem(KEY) ?? "null")); } catch { return DEFAULT_LIST_READ_OPTIONS; }
}
export function saveListRange(value: ListReadOptions): void {
  try { window.localStorage.setItem(KEY, JSON.stringify(value)); } catch { /* 覚えられなくても、この場では使える。 */ }
}

type Draft = Record<"pages" | "from" | "to" | "intervalSeconds", string>;

/** 一覧の何ページを読むか。選べることと範囲はデスクトップ版と同じ。 */
export function ListRangeSheet({ value, onClose, onApply }: { value: ListReadOptions; onClose: () => void; onApply: (value: ListReadOptions) => void }) {
  const [range, setRange] = useState(value.range);
  const [stopAtSaved, setStopAtSaved] = useState(value.stopAtSaved);
  const [draft, setDraft] = useState<Draft>({ pages: String(value.pages), from: String(value.from), to: String(value.to), intervalSeconds: String(value.intervalSeconds) });
  const number = (key: keyof Draft, label: string, min: number, max: number) => <input aria-label={label} type="number" inputMode="numeric" min={min} max={max} value={draft[key]} onFocus={(event) => event.target.select()} onChange={(event) => setDraft((old) => ({ ...old, [key]: event.target.value }))} />;
  const parsed = (key: keyof Draft) => draft[key].trim() ? Number(draft[key]) : value[key];
  const apply = () => onApply(normalizeListReadOptions({ range, stopAtSaved, pages: parsed("pages"), from: parsed("from"), to: parsed("to"), intervalSeconds: parsed("intervalSeconds") }));
  return <Sheet title="読み取る範囲" className="list-range" onClose={onClose} footer={<button type="button" className="primary-button" onClick={apply}>この範囲にする</button>}>
    <SettingChoice label="範囲" name="読み取る範囲" value={range ? "range" : "here"} options={[["here", "表示中のページから"], ["range", "ページを指定"]]} onChange={(next) => setRange(next === "range")} />
    {range
      ? <div className="list-range-row"><span>ページ</span><span>{number("from", "最初のページ", 1, MAX_LIST_PAGE_NUMBER)}<i aria-hidden="true">〜</i>{number("to", "最後のページ", 1, MAX_LIST_PAGE_NUMBER)}</span></div>
      : <div className="list-range-row"><span>ページ数</span><span>{number("pages", "ページ数", 1, MAX_LIST_PAGES)}<i>ページ</i></span></div>}
    <div className="list-range-row"><span>ページごとの間隔</span><span>{number("intervalSeconds", "間隔（秒）", MIN_LIST_INTERVAL_SECONDS, MAX_LIST_INTERVAL_SECONDS)}<i>秒</i></span></div>
    {!range && <label className="list-range-row"><span>保存済みだけのページで止める</span><input type="checkbox" checked={stopAtSaved} onChange={(event) => setStopAtSaved(event.target.checked)} /></label>}
    <p className="settings-help">2ページ以上を読むと、ログイン中のアカウントで別のページを開くので、その分の通信が増えます。</p>
  </Sheet>;
}
