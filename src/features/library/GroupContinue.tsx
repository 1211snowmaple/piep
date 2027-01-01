import { continueLabel } from "@shared/nextReads";
import { type ReactNode } from "react";
import { Button, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useAppNavigate } from "@/app/router";
import { ClippedTooltip } from "@/components/ClippedTooltip";
import { formatFreshness, formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { shelfGroupReading, type ShelfGroupReading } from "@/services/shelfApi";

/** シリーズ・コレクションの見出しの下段。どこまで読んだかと、続きへの入口。 */
export function GroupContinue({ kind, group, children }: {
  kind: "series" | "collection";
  group: string | null;
  /** 続きを読むの手前に並べる操作。 */
  children?: ReactNode;
}) {
  const navigate = useAppNavigate();
  const reading = useQuery({
    queryKey: ["group-reading", kind, group],
    queryFn: () => shelfGroupReading(kind, group!),
    enabled: Boolean(group),
    // 位置は、印が変わらない間も動く。読む画面から戻るたびに読み直す。
    staleTime: 0,
  });
  const unit = kind === "series" ? "話" : "作品";
  const { data } = reading;
  const next = data?.next ?? null;
  return (
    <div className="group-continue">
      <div className="group-continue__text">
        {data && data.total > 0 && <Text component="span" size="sm" className="group-continue__count">読了 <b>{formatNumber(data.finished)}</b> / {formatNumber(data.total)}{unit}</Text>}
        {next && (
          <ClippedTooltip label={next.title}>
            <Text component="span" size="sm" c="dimmed" className="group-continue__title">{next.title}</Text>
          </ClippedTooltip>
        )}
        {next?.progress && <Text component="span" size="sm" c="dimmed" className="group-continue__place">{place(next)}</Text>}
      </div>
      <div className="group-continue__actions">
        {children}
        {next && (
          <Button leftSection={<Icons.read size={IconSize.menu} />} onClick={() => navigate(`/reader/${next.id}`)}>
            {continueLabel(next.readAt !== null, data?.finished ?? 0)}
          </Button>
        )}
      </div>
    </div>
  );
}

function place({ progress, readAt }: NonNullable<ShelfGroupReading["next"]>): string {
  if (!progress) return "";
  const at = progress.pages > 1 ? `${progress.page} / ${progress.pages}ページ` : `${Math.round(progress.ratio * 100)}%`;
  return readAt === null ? at : `${at}・${formatFreshness(readAt)}`;
}
