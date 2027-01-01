import { formatNumber } from "@shared/format";
import { ConfirmSheet } from "./ConfirmSheet";
import { Icons, SHELF_ICON } from "./icons";
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { isTauri } from "@tauri-apps/api/core";
import { useQuery } from "@tanstack/react-query";
import { providerLabel } from "@shared/brand/providers";
import { PiepLockup } from "@shared/ui/PiepLockup";
import { ProviderMark } from "@shared/ui/ProviderMark";
import type { BrowserSource } from "./sourceBrowser";
import type { AppPage } from "./appHistory";
import { defaultPcSearch, searchPcWorks, type PcConnectionStatus, type PcSearchCriteria } from "./pcApi";
import type { SavedCondition } from "./librarySort";
import { useReadingWorks } from "./readingWorks";

export type Section = "pc" | "offline" | "saves" | "settings";
export type Shelf = "all" | "favorite" | "reading" | "finished" | "revised" | "attention";

const shelfCriteria: Record<Exclude<Shelf, "reading" | "finished">, Partial<PcSearchCriteria>> = { all: {}, favorite: { favorite: true }, revised: { revision: "revised" }, attention: { acquisition: "attention" } };

function currentShelf(page: AppPage): Shelf | null {
  if (page.name !== "library" || page.tab !== "works") return null;
  if (page.shelf) return page.shelf;
  for (const shelf of ["all", "favorite", "revised", "attention"] as const) {
    const wanted: PcSearchCriteria = { ...defaultPcSearch, ...shelfCriteria[shelf] };
    if ((Object.keys(wanted) as (keyof PcSearchCriteria)[]).every((key) => ["sort", "tagMode", "dateField"].includes(key) || JSON.stringify(page.criteria[key]) === JSON.stringify(wanted[key]))) return shelf;
  }
  return null;
}

/** 行き先のサイドバーを、押して開く引き出しにする形。横向きの携帯は、左端に下メニューと同じ行き先を立てる。 */
export const drawerLayout = "(max-width: 599px), (max-width: 900px) and (orientation: portrait), (max-height: 480px) and (orientation: landscape)";

function useShelfCount(shelf: Exclude<Shelf, "reading" | "finished">, enabled: boolean): number | null {
  return useQuery({
    queryKey: ["shelf-count", shelf],
    // 欲しいのは件数だけ。一覧の中身を運ばない。
    queryFn: () => searchPcWorks({ ...defaultPcSearch, ...shelfCriteria[shelf], sort: "saved:desc" }, null, null, null, 1),
    enabled,
    staleTime: 60_000,
    select: (page) => page.totalEstimate ?? null,
  }).data ?? null;
}

/** サイドバーの下の一行。デスクトップ版の「● デスクトップ v0.35.0」と同じ形で、つながり方と版を出す。 */
function connectionLabel(status: PcConnectionStatus | null): string {
  if (!status?.paired) return "サーバー未登録";
  if (status.reachable) return "オンライン";
  if (status.issue === "not_ready") return "サーバー準備中";
  return "オフライン";
}

function useAppVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    getVersion().then((value) => { if (alive) setVersion(value); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  return version;
}

function ShelfItem({ icon, label, count, active, attention, buttonRef, onClick }: { icon: ReactNode; label: string; count: number | null; active: boolean; attention?: boolean; buttonRef?: Ref<HTMLButtonElement>; onClick: () => void }) {
  return <button type="button" ref={buttonRef} className={active ? "shelf-item active" : "shelf-item"} aria-current={active ? "page" : undefined} onClick={onClick}>
    {icon}<span>{label}</span>{count !== null && <small className={attention ? "count-badge" : undefined}>{formatNumber(count)}</small>}
  </button>;
}

/**
 * デスクトップ版のサイドバーと同じ組み立て。ライブラリの下に棚を字下げして並べ、
 * その下に保存した検索を置く。条件の入力は絞り込みの面へ移し、ここは行き先だけにする。
 * 下メニューのある幅では、端末内と設定は下メニューに任せて二重に置かない。
 */
export function AppSidebar({ open, section, page, status, savedConditions, failed, firstControlRef, onSection, onShelf, onBrowse, onUpdates, onJobs, onCondition, onRemoveCondition }: {
  open: boolean;
  section: Section;
  page: AppPage;
  status: PcConnectionStatus | null;
  savedConditions: SavedCondition[];
  /** 失敗した保存の数。 */
  failed: number;
  firstControlRef: Ref<HTMLButtonElement>;
  onSection: (section: Section) => void;
  onShelf: (shelf: Shelf) => void;
  onBrowse: (source: BrowserSource) => void;
  onUpdates: () => void;
  onJobs: () => void;
  onCondition: (condition: SavedCondition) => void;
  onRemoveCondition: (condition: SavedCondition) => void;
}) {
  const reachable = Boolean(status?.reachable);
  const destinations = useRef<HTMLDivElement>(null);
  // 低い画面では行き先の列が縦に送れる。選択中の行が下に隠れたままにならないようにする。
  useEffect(() => { [...destinations.current?.querySelectorAll('[aria-current="page"]') ?? []].pop()?.scrollIntoView?.({ block: "nearest" }); }, [page, section, open]);
  const version = useAppVersion();
  const active = currentShelf(page);
  // 閉じている引き出しの数字のために、起動時の通信を増やさない。
  const visible = open || !window.matchMedia(drawerLayout).matches;
  const [removing, setRemoving] = useState<SavedCondition | null>(null);
  const reading = useReadingWorks(false, reachable && visible);
  const finished = useReadingWorks(true, reachable && visible);
  const all = useShelfCount("all", reachable && visible);
  const favorite = useShelfCount("favorite", reachable && visible);
  const revised = useShelfCount("revised", reachable && visible);
  const attention = useShelfCount("attention", reachable && visible);

  const destination = (id: Section, label: string, icon: ReactNode) => <button type="button" className={section === id ? "nav-item active" : "nav-item"} aria-current={section === id ? "page" : undefined} onClick={() => onSection(id)}>{icon}<span>{label}</span></button>;

  return <aside className={open ? "sidebar mobile-open" : "sidebar"} id="app-navigation" aria-label="サイドバー">
    <div className="brand"><PiepLockup size={24} /></div>
    <nav className="side-nav" aria-label="画面の移動">
      <div className="side-scroll" ref={destinations}>
      <div className="side-destination">{destination("pc", "ライブラリ", <Icons.library className="icon" aria-hidden="true" />)}</div>
      <div className="shelf-list">
        <ShelfItem buttonRef={firstControlRef} icon={<SHELF_ICON.all aria-hidden="true" />} label="すべて" count={all} active={active === "all"} onClick={() => onShelf("all")} />
        <ShelfItem icon={<SHELF_ICON.favorite aria-hidden="true" />} label="お気に入り" count={favorite} active={active === "favorite"} onClick={() => onShelf("favorite")} />
        <ShelfItem icon={<SHELF_ICON.reading aria-hidden="true" />} label="読みかけ" count={reading.length} active={active === "reading"} onClick={() => onShelf("reading")} />
        <ShelfItem icon={<SHELF_ICON.finished aria-hidden="true" />} label="読了" count={finished.length} active={active === "finished"} onClick={() => onShelf("finished")} />
        <ShelfItem icon={<SHELF_ICON.revised aria-hidden="true" />} label="改稿あり" count={revised} active={active === "revised"} onClick={() => onShelf("revised")} />
        <ShelfItem icon={<SHELF_ICON.attention aria-hidden="true" />} label="要確認" count={attention} active={active === "attention"} onClick={() => onShelf("attention")} />
      </div>
      <div className="side-destination side-saves">
        {destination("saves", "保存", <Icons.collect className="icon" aria-hidden="true" />)}
        <div className="shelf-list">
          {(["pixiv", "fanbox"] as const).map((source) => <ShelfItem key={source} icon={<ProviderMark provider={source} compact />} label={`${providerLabel(source)}から保存`} count={null} active={page.name === "browse" && page.source === source} onClick={() => onBrowse(source)} />)}
          <ShelfItem icon={<Icons.updates aria-hidden="true" />} label="自動保存" count={null} active={page.name === "updates"} onClick={onUpdates} />
          <ShelfItem icon={<Icons.activity aria-hidden="true" />} label="処理状況" count={failed || null} attention active={page.name === "jobs"} onClick={onJobs} />
        </div>
      </div>
      <div className="saved-search">
        <span className="sidebar-group-label">保存した検索</span>
        {savedConditions.length > 0
          ? <ul>{savedConditions.map((condition) => <li key={condition.id}><button type="button" className="shelf-item" onClick={() => onCondition(condition)}><Icons.search aria-hidden="true" /><span>{condition.name}</span></button><button type="button" className="saved-search-remove" aria-label={`${condition.name}を削除`} onClick={() => setRemoving(condition)}><Icons.cancel aria-hidden="true" /></button></li>)}</ul>
          : <p>絞り込みの条件を保存すると、ここから開けます。</p>}
      </div>
      </div>
      <div className="side-destination side-destination--end">
        {destination("offline", "端末内", <Icons.offlineShelf className="icon" aria-hidden="true" />)}
        {destination("settings", "設定", <Icons.settings className="icon" aria-hidden="true" />)}
      </div>
    </nav>
    <div className={reachable ? "sidebar-bottom connected" : "sidebar-bottom"} role="status"><span className="status-dot" aria-hidden="true" /><span className="sidebar-connection">{connectionLabel(status)}</span>{version && <span className="sidebar-version">v{version}</span>}</div>
    {removing && <ConfirmSheet title="保存した検索を削除しますか？" action="削除" onClose={() => setRemoving(null)} onConfirm={() => { onRemoveCondition(removing); setRemoving(null); }}>「{removing.name}」を削除します。作品は消えません。</ConfirmSheet>}
  </aside>;
}
