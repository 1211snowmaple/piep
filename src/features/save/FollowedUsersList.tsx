import { Badge, Checkbox } from "@mantine/core";
import { mergePageRows, type PageRows } from "@/features/browser/downloadCandidates";

/** フォロー一覧から読み取った作者（クリエイター）の行。`watched` は監視に登録済みかどうか。 */
export interface FollowedUserRow {
  userId: string;
  name: string;
  watched: boolean;
  selected: boolean;
}

/** すでにある行の選択を引き継ぎ、監視への登録状態を更新する。 */
export function mergeFollowedUsers(
  current: PageRows<FollowedUserRow> | undefined,
  incoming: FollowedUserRow[],
  pageNumber: number,
): PageRows<FollowedUserRow> {
  return mergePageRows(current, incoming, pageNumber, (row) => row.userId, (row, fresh) => (
    row.watched === fresh.watched ? row : { ...row, watched: fresh.watched }
  ));
}

export function FollowedUsersList({ rows, disabled, onToggle }: {
  rows: FollowedUserRow[];
  disabled: boolean;
  onToggle: (userId: string, selected: boolean) => void;
}) {
  return rows.map((row) => (
    <div key={row.userId} className="candidate-row" data-selected={(row.selected && !row.watched) || undefined} data-saved={row.watched || undefined}>
      <span className="candidate-row__mark">
        <Checkbox
          aria-label={`${row.name}を監視対象に追加する`}
          disabled={row.watched || disabled}
          checked={row.selected && !row.watched}
          onChange={(event) => onToggle(row.userId, event.currentTarget.checked)}
        />
      </span>
      <div className="candidate-row__copy">
        <p className="candidate-row__title">{row.name}</p>
        <div className="candidate-row__facts">
          <span className="line-clamp-1">ID {row.userId}</span>
          {row.watched && <Badge size="sm" variant="light" color="gray" tt="none">監視中</Badge>}
        </div>
      </div>
    </div>
  ));
}
