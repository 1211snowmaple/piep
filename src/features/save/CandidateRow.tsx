import { memo } from "react";
import { Checkbox, Loader } from "@mantine/core";
import { DetailedStatusBadge } from "@/components/DetailedStatusBadge";
import { Icons, IconSize } from "@/lib/icons";
import type { SidebarItem } from "@/features/browser/downloadCandidates";
import { isSelectableItem } from "./saveJobRows";

/**
 * 候補の一行。**メモ化しておく。**
 *
 * 保存は1件ごとに `items` を組み直すので、素のままだと**そのたびに全行が
 * 描き直される**。818件の保存なら 818行 x 2回 x 818件で百万回を超え、
 * その確保が積み上がって画面のプロセスがメモリ不足で落ちた（実際に落ちた）。
 * 変わるのは1行だけなので、他の行は前の結果を使い回す。
 *
 * そのためには押したときの関数も毎回作り直さないことが要る。作り直すと
 * props が毎回変わり、メモ化は素通しになる。
 */
export const CandidateRow = memo(function CandidateRow({
  item,
  disabled,
  onToggle,
}: {
  item: SidebarItem;
  disabled: boolean;
  onToggle: (id: string) => void;
}) {
  const status = item.status;
  const saved = status === "success" || status === "skipped";
  return (
    <div
      className="candidate-row"
      data-selected={(item.selected && isSelectableItem(item)) || undefined}
      data-saved={saved || undefined}
    >
      {/* 左の印はどの状態でも同じ幅。保存が進んでも題名の位置が変わらない。 */}
      <span className="candidate-row__mark">
        {saved ? <Icons.confirm size={IconSize.action} aria-hidden />
          : status === "downloading" ? <Loader size={16} aria-hidden />
            : (
              <Checkbox
                checked={item.selected && status !== "held"}
                disabled={disabled || status === "held"}
                onChange={() => onToggle(item.id)}
                aria-label={`${item.title}を保存対象にする`}
              />
            )}
      </span>
      <div className="candidate-row__copy">
        <p className="candidate-row__title line-clamp-2" title={item.title}>{item.title}</p>
        {/* 状態の札は二行目の右に置く。札が付いても行の高さと題名の折り返しは変わらない。
            理由は行に出さず、札から開く。 */}
        <div className="candidate-row__facts">
          <span className="line-clamp-1">{[item.subtitle, `ID ${item.id}`].filter(Boolean).join("・")}</span>
          {status && STATUS[status] && (
            <DetailedStatusBadge title={item.title} {...STATUS[status]} detail={item.error} />
          )}
        </div>
      </div>
    </div>
  );
});

/** 更新の画面の候補と同じ札と言葉。「保存済み」は、選ぶ前から棚にあった物。 */
const STATUS: Partial<Record<NonNullable<SidebarItem["status"]>, { label: string; color: string }>> = {
  held: { label: "保留", color: "yellow" },
  downloading: { label: "保存中", color: "blue" },
  success: { label: "保存した", color: "green" },
  skipped: { label: "保存済み", color: "gray" },
  failed: { label: "失敗", color: "red" },
};
