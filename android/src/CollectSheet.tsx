import { matchesNames } from "@shared/searchText";
import { formatNumber } from "@shared/format";
import { useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Icons } from "./icons";
import { showNotice } from "./editNotice";
import { getPcWorkCollections, listPcCollections, pcErrorMessage, type PcCollection, type PcWork } from "./pcApi";
import { changeCollection, connectedShelf, connectedShelfKey, createCollection } from "./shelf";
import { Sheet } from "./Sheet";

/** 名前の長さ。サーバーの `MAX_COLLECTION_TITLE` と同じ。 */
const MAX_COLLECTION_TITLE = 200;

/**
 * 作品をコレクションに入れる・外す。一作品なら、いま入っているものに印が付き、押すと付け外しできる。
 * まとめて選んだ作品は、入っているかがまちまちなので足すだけにする。
 */
export function CollectSheet({ works, onClose, onAdded }: { works: PcWork[]; onClose: () => void; /** まとめて選んだ作品を入れ終えた。 */ onAdded?: () => void }) {
  const queryClient = useQueryClient();
  const nameId = useId();
  const [query, setQuery] = useState("");
  const [title, setTitle] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const single = works.length === 1 ? works[0] : null;
  const list = useQuery({ queryKey: ["collections", connectedShelfKey()], queryFn: listPcCollections });
  const joined = useQuery({ queryKey: ["work-collections", single?.id, connectedShelfKey()], queryFn: () => getPcWorkCollections(single!.id), enabled: single !== null });
  const member = useMemo(() => new Set((joined.data ?? []).map((collection) => collection.id)), [joined.data]);
  // 開いたときの順番のまま並べる。付け外しのたびに更新順へ並べ替えると、次に押す行が指の下で入れ替わる。
  const order = useRef<Map<string, number> | null>(null);
  if (!order.current && list.data) order.current = new Map(list.data.map((collection, index) => [collection.id, index]));
  // この面で作ったものは、先頭に出す。
  const placeOf = (collection: PcCollection) => order.current?.get(collection.id) ?? -1;
  const shown = [...list.data ?? []].sort((left, right) => placeOf(left) - placeOf(right)).filter((collection) => matchesNames(query, collection.name));
  const ids = works.map((work) => work.id);
  const noun = single ? "" : `${formatNumber(works.length)}作品を`;

  const change = async (label: string, run: (shelf: NonNullable<ReturnType<typeof connectedShelf>>) => Promise<unknown>, done: string) => {
    const shelf = connectedShelf();
    if (!shelf || busy) return false;
    setBusy(label);
    setProblem(null);
    try {
      await run(shelf);
      await Promise.all(["work-collections", "collections", "collection", "entity-detail"].map((name) => queryClient.invalidateQueries({ queryKey: [name] })));
      showNotice(done, false);
      return true;
    } catch (error) {
      setProblem(pcErrorMessage(error));
      return false;
    } finally { setBusy(null); }
  };

  const toggle = async (collection: PcCollection) => {
    const on = member.has(collection.id);
    const changed = await change(collection.id, (shelf) => changeCollection(shelf, collection.id, on ? [] : ids, on ? ids : []), on ? `「${collection.name}」から外しました` : `${noun}「${collection.name}」に追加しました`);
    if (changed && (onAdded || !single)) { onClose(); onAdded?.(); }
  };
  const create = async () => {
    const name = title?.trim();
    if (!name) return;
    if (await change("new", (shelf) => createCollection(shelf, name, ids), `「${name}」を作って追加しました`)) { setTitle(null); if (onAdded || !single) { onClose(); onAdded?.(); } }
  };

  return <Sheet title="コレクションに追加" className="collect-sheet" onClose={onClose} footer={title === null
    ? <button type="button" className="secondary-button collect-new" onClick={() => setTitle("")}><Icons.add aria-hidden="true" />新しいコレクション</button>
    : <form className="collect-form" onSubmit={(event) => { event.preventDefault(); void create(); }}>
      <label htmlFor={nameId}>新しいコレクションの名前</label>
      <input id={nameId} autoFocus value={title} maxLength={MAX_COLLECTION_TITLE} onChange={(event) => setTitle(event.target.value)} />
      <button type="button" className="secondary-button" onClick={() => setTitle(null)}>キャンセル</button>
      <button type="submit" className="primary-button" disabled={!title.trim() || busy !== null}>作成して追加</button>
    </form>}>
    {!single && <p className="filter-hint">{formatNumber(works.length)}作品を追加するコレクションを選びます。</p>}
    {problem && <p className="inline-alert" role="alert">{problem}</p>}
    {(list.data?.length ?? 0) > 6 && <label className="entity-search-field"><Icons.search aria-hidden="true" /><input type="search" aria-label="コレクションを検索" placeholder="コレクションを検索" value={query} onChange={(event) => setQuery(event.target.value)} /></label>}
    {list.isPending || (single && joined.isPending) ? <p className="filter-hint" role="status">読み込んでいます…</p>
      : list.error || joined.error ? <p className="inline-alert" role="alert">{pcErrorMessage(list.error ?? joined.error)}</p>
        : shown.length ? <ul className="collect-list">{shown.map((collection) => {
          const on = member.has(collection.id);
          return <li key={collection.id}><button type="button" role={single ? "checkbox" : undefined} aria-checked={single ? on : undefined} disabled={busy !== null} onClick={() => void toggle(collection)}>
            {single && <span className="check-box" data-on={on || undefined} aria-hidden="true">{busy === collection.id ? <Icons.busy /> : on && <Icons.confirm />}</span>}
            <span className="collect-name"><strong>{collection.name}</strong><small>{formatNumber(collection.memberCount)}作品{collection.collectionKind === "ordered" ? "・順序付き" : ""}</small></span>
          </button></li>;
        })}</ul>
          : <p className="filter-hint">{query.trim() ? "該当するコレクションがありません。" : "コレクションはまだありません。下のボタンから作れます。"}</p>}
  </Sheet>;
}
