import { Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import type { QueryClient } from "@tanstack/react-query";
import { DANGER_CONFIRM } from "@/components/DangerButton";
import { invalidateShelf } from "@/features/library/shelf";
import { errorMessage } from "@/lib/format";
import { shelfRemoveWork } from "@/services/shelfApi";

/** 作品を棚から外す前の確認。カードと作品の画面で同じ物を使う。 */
export function confirmRemoveWork(queryClient: QueryClient, work: { id: string; title: string }, onRemoved?: () => void) {
  modals.openConfirmModal({
    title: "この作品をライブラリから外しますか？",
    children: <Text size="sm">「{work.title}」を一覧から外します。保存した版・編集・コレクションの記録は残り、もう一度保存すると戻ります。</Text>,
    labels: { confirm: "外す", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: async () => {
      try {
        await shelfRemoveWork(work.id);
        // 外した作品の画面を読み直して「見つかりません」を見せないよう、先に離れる。
        onRemoved?.();
        await invalidateShelf(queryClient);
        notifications.show({ color: "green", message: "作品をライブラリから外しました" });
      } catch (error) {
        notifications.show({ color: "red", title: "外せません", message: errorMessage(error) });
      }
    },
  });
}
