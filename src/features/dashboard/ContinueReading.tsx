import { Button, Group, Progress, Text, Title, UnstyledButton } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { ClippedTooltip } from "@/components/ClippedTooltip";
import { WorkCover } from "@/components/WorkCover";
import { shelfEntry } from "@/features/library/shelf";
import { useAppNavigate } from "@/app/router";
import { formatFreshness, formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { shelfContinueReading, type ShelfContinueReading } from "@/services/shelfApi";
import { shelfCounts } from "@/services/shelfHealthApi";
import { splitSeriesTitle } from "@shared/workTitle";

/** 一番広い窓で横に並ぶ数。狭い窓では、入る数だけを見せる（`app.css`）。 */
const SHOWN = 4;

/** ホームの「読みかけ」。どれも一押しで続きへ進める。読みかけが無ければ何も出さない。 */
export function ContinueReading() {
  const navigate = useAppNavigate();
  const rows = useQuery({
    queryKey: ["dashboard", "continue-reading"],
    queryFn: () => shelfContinueReading(SHOWN),
    // 位置は、読みかけ・読了の印が変わらない間も動く。ホームへ戻るたびに読み直す。
    staleTime: 0,
  });
  const counts = useQuery({ queryKey: ["library-shelf-counts"], queryFn: shelfCounts, staleTime: 30_000 });
  if (!rows.data?.length) return null;
  const total = counts.data?.reading ?? 0;
  return (
    <section aria-labelledby="home-reading">
      <Group justify="space-between" mb="xs" wrap="nowrap">
        <Title order={2} id="home-reading">読みかけ</Title>
        {total > 0 && (
          <Button variant="subtle" rightSection={<Icons.next size={IconSize.menu} />} onClick={() => navigate("/library?shelf=reading")}>
            すべて表示 {formatNumber(total)}作品
          </Button>
        )}
      </Group>
      <div className="continue-reading">
        <div className="continue-reading__grid">
          {rows.data.map((row, index) => <ContinueCard key={row.id} row={row} main={index === 0} />)}
        </div>
      </div>
    </section>
  );
}

function ContinueCard({ row, main }: { row: ShelfContinueReading; main: boolean }) {
  const navigate = useAppNavigate();
  const work = shelfEntry(row);
  const { lead, rest } = splitSeriesTitle(work.title, work.seriesTitle);
  const open = () => navigate(`/reader/${work.id}`);
  const { progress } = row;
  const place = progress === null
    ? `${formatNumber(work.textLength)}字`
    : progress.pages > 1 ? `${progress.page} / ${progress.pages}ページ` : `${Math.round(progress.ratio * 100)}%`;
  const action = progress === null ? "読む" : "続きを読む";
  return (
    <article className="continue-card">
      <WorkCover work={work} variant="compact" />
      <div className="continue-card__body">
        <Text className="continue-card__lead">{row.nextEpisode ? "次の話" : lead ? work.seriesTitle : work.authorName}</Text>
        <ClippedTooltip label={work.title}>
          <UnstyledButton className="continue-card__title" role="link" aria-label={`${work.title}：${action}`} onClick={open}>{rest}</UnstyledButton>
        </ClippedTooltip>
        <div className="continue-card__bar">
          {progress && <Progress size={4} value={progress.ratio * 100} aria-label={`${work.title}の読んだところ`} />}
        </div>
        <div className="continue-card__foot">
          <Text component="span">{place}<br />{formatFreshness(new Date(row.readAt).toISOString())}</Text>
          {/* 題の押せる面がカード全体を覆うので、読み上げと Tab では一つにまとめる。 */}
          <Button size="xs" variant={main ? "filled" : "default"} tabIndex={-1} aria-hidden onClick={open}>{action}</Button>
        </div>
      </div>
    </article>
  );
}
