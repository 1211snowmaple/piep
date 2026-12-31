import { Icons, type LucideIcon } from "@/lib/icons";

/** ライブラリの棚。サイドバーに並ぶ順。 */
export type LibraryShelf = "all" | "favorite" | "reading" | "finished" | "revised";

interface LibraryShelfDefinition {
  value: LibraryShelf;
  label: string;
  /** この棚に対応するライブラリの URL。 */
  search: string;
}

export const LIBRARY_SHELVES: LibraryShelfDefinition[] = [
  { value: "all", label: "すべて", search: "" },
  { value: "favorite", label: "お気に入り", search: "favorite=1" },
  { value: "reading", label: "読みかけ", search: "shelf=reading" },
  { value: "finished", label: "読了", search: "shelf=finished" },
  // かつてここは「更新監視」だった。作品ごとの監視フラグを集める棚だったが、
  // 監視の単位は作者・シリーズであって作品ではないので、実際には誰も作品を
  // 立てず、常に空の棚がひとつ置かれていた。棚が答えるべき問いは
  // 「どれを取り直すべきか」である。watch=watched は絞り込みとしては残る。
  { value: "revised", label: "改稿あり", search: "revised=1" },
];

export const SHELF_ICON: Record<LibraryShelf, LucideIcon> = {
  all: Icons.library,
  favorite: Icons.favorite,
  reading: Icons.read,
  finished: Icons.success,
  // 新作・改稿の画面と同じ記号にする。「取得元が直した」と「それを見つける場所」が
  // 別の絵だと、同じ話をしていることが伝わらない。
  revised: Icons.updates,
};

/**
 * ライブラリの URL が、どの棚を表示しているか。
 *
 * ほかに絞り込みのない一覧だけを棚とみなす。検索語や条件を足した時点で
 * もうその棚ではないので、サイドバーで強調すると嘘になる。
 */
export function activeShelf(pathname: string, params: URLSearchParams): LibraryShelf | null {
  if (pathname !== "/library") return null;
  if (params.get("saved")) return null;
  if (params.get("q")) return null;
  if (params.get("tab") && params.get("tab") !== "works") return null;
  const shelfParams = new Set(["tab", "favorite", "shelf", "revised", "revision", "sort", "order", "page", "view", "intent"]);
  if ([...params.keys()].some((key) => !shelfParams.has(key))) return null;
  if (params.has("revision") && params.get("revision") !== "revised") return null;
  if (params.has("favorite") && params.get("favorite") !== "1") return null;
  if (params.has("shelf") && params.get("shelf") !== "reading" && params.get("shelf") !== "finished") return null;
  const favorite = params.get("favorite") === "1";
  const shelf = params.get("shelf");
  const revised = params.get("revised") === "1" || params.get("revision") === "revised";
  if (shelf === "reading" || shelf === "finished") return favorite || revised ? null : shelf;
  if (revised) return favorite ? null : "revised";
  return favorite ? "favorite" : "all";
}
