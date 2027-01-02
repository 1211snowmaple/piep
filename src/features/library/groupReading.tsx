import { Button } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQuery } from "@tanstack/react-query";
import { continueLabel } from "@shared/nextReads";
import { useAppNavigate } from "@/app/router";
import { ClippedTooltip } from "@/components/ClippedTooltip";
import { HeroFact } from "@/components/DetailHero";
import { errorMessage, formatFreshness, formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { shelfGroupReading, type ShelfGroupReading } from "@/services/shelfApi";

type GroupKind = "series" | "collection";

/** シリーズ・コレクションをどこまで読んだかと、次に読む作品。 */
export function useGroupReading(kind: GroupKind, group: string | null) {
  return useQuery({
    queryKey: ["group-reading", kind, group],
    queryFn: () => shelfGroupReading(kind, group!),
    enabled: Boolean(group),
    // 位置は、印が変わらない間も動く。読む画面から戻るたびに読み直す。
    staleTime: 0,
  }).data ?? null;
}

/** 見出しの事実の二段目。読んだ数と、次に読む作品。 */
export function GroupReadingFacts({ kind, reading }: { kind: GroupKind; reading: ShelfGroupReading | null }) {
  if (!reading || reading.total === 0) return null;
  const { next } = reading;
  return <>
    <span className="work-hero__facts-break" />
    <HeroFact>読了 <b>{formatNumber(reading.finished)}</b> / {formatNumber(reading.total)}{kind === "series" ? "話" : "作品"}</HeroFact>
    {next?.progress && <HeroFact>{place(next)}</HeroFact>}
    {next && <ClippedTooltip label={next.title}><span className="work-hero__fact detail-hero__next line-clamp-1">{next.title}</span></ClippedTooltip>}
  </>;
}

/** 青い主操作。読む物が無い束には出さない。 */
export function GroupReadButton({ reading }: { reading: ShelfGroupReading | null }) {
  const navigate = useAppNavigate();
  const next = reading?.next;
  if (!next) return null;
  return (
    <Button className="work-hero__action work-hero__read" leftSection={<Icons.read size={IconSize.action} />} onClick={() => navigate(`/reader/${next.id}`)}>
      {continueLabel(next.readAt !== null, reading.finished)}
    </Button>
  );
}

/** 一覧のカードの「読む」。続きの作品は、押したときに引く。 */
export function useOpenGroup() {
  const navigate = useAppNavigate();
  return async (kind: GroupKind, group: () => Promise<string | null>, page: string) => {
    try {
      const id = await group();
      const next = id ? (await shelfGroupReading(kind, id)).next : null;
      navigate(next ? `/reader/${next.id}` : page);
    } catch (error) {
      notifications.show({ color: "red", title: "開けません", message: errorMessage(error) });
    }
  };
}

function place({ progress, readAt }: NonNullable<ShelfGroupReading["next"]>): string {
  if (!progress) return "";
  const at = progress.pages > 1 ? `${progress.page} / ${progress.pages}ページ` : `${Math.round(progress.ratio * 100)}%`;
  return readAt === null ? at : `${at}・${formatFreshness(readAt)}`;
}
