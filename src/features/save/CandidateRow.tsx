import { memo } from "react";
import { Box, Card, Checkbox, Group, Stack, Text, ThemeIcon } from "@mantine/core";
import { DetailedStatusBadge } from "@/components/DetailedStatusBadge";
import { Icons, IconSize } from "@/lib/icons";
import type { SidebarItem } from "@/features/browser/downloadCandidates";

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
  return (
    <Card
      p="sm"
      className="candidate-row"
      data-selected={(item.selected && status !== "held") || undefined}
    >
      <Group wrap="nowrap" align="flex-start">
        <Checkbox
          checked={item.selected && status !== "held"}
          disabled={disabled || status === "success" || status === "skipped" || status === "held"}
          onChange={() => onToggle(item.id)}
          aria-label={`${item.title}を保存対象にする`}
          mt={3}
        />
        <Stack gap={3} flex={1} miw={0}>
          <Text size="sm" fw={650} className="line-clamp-2">
            {item.title}
          </Text>
          {item.subtitle && (
            <Text size="xs" c="dimmed" className="line-clamp-1">
              {item.subtitle}
            </Text>
          )}
          <Text size="10px" c="dimmed">
            ID {item.id}
          </Text>
        </Stack>
        {/* 状態の欄は、何も出ていないときも同じ幅を取る。状態が変わるたびに題名の幅が変わらないように。
            理由は行に出さず札から開く。失敗したとたんに行が伸びて下の行が動くのを避けるため。 */}
        <Box className="candidate-status">
          {status && STATUS[status] && (
            <DetailedStatusBadge title={item.title} {...STATUS[status]} detail={item.error} />
          )}
        </Box>
      </Group>
    </Card>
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

export function EmptyCandidates({ supportedPages }: { supportedPages: string }) {
  return (
    <Stack align="center" ta="center" py={48} px="md">
      <ThemeIcon size={48} radius="xl" variant="light" color="gray">
        <Icons.link size={IconSize.feature} />
      </ThemeIcon>
      <Text size="sm" fw={700}>
        ページを開いて候補を取得
      </Text>
      <Text size="xs" c="dimmed">
        {supportedPages}に対応しています。
      </Text>
    </Stack>
  );
}
