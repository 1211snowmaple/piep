import { Button, Card, Group, Stack, Text, Title, UnstyledButton } from "@mantine/core";
import { useAppNavigate } from "@/app/router";
import { ClippedTooltip } from "@/components/ClippedTooltip";
import { WorkCard } from "@/components/WorkCard";
import { WorkCover } from "@/components/WorkCover";
import { formatNumber, parseDate } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { ProviderMark } from "@shared/ui/ProviderMark";
import type { ShelfEntry } from "@/types/library";
import { WorkCardFrame } from "@shared/ui/WorkCardFrame";
import { splitSeriesTitle } from "@shared/workTitle";
import { dayName, recentSections, type RecentSection } from "./recentDays";

/** 一つのまとまりに出すカードの数。残りは、その日で絞った一覧で見る。 */
const SECTION_CARDS = 6;
/** まとめたカードに題を並べる数。 */
const GROUP_TITLES = 4;
/** 出すまとまりの数。 */
const SECTIONS = 3;

const DAY = new Intl.DateTimeFormat("ja-JP", { year: "numeric", month: "numeric", day: "numeric", weekday: "short" });

/** 最近保存した作品。保存した日で分け、同じ作者の続けての保存は一枚にまとめる。 */
export function RecentWorks({ works, more }: { works: ShelfEntry[]; more: boolean }) {
  const navigate = useAppNavigate();
  return (
    <section aria-labelledby="home-recent">
      <Group justify="space-between" mb="xs" wrap="nowrap">
        <Title order={2} id="home-recent">最近保存した作品</Title>
        <Button variant="subtle" rightSection={<Icons.next size={IconSize.menu} />} onClick={() => navigate("/library")}>すべて表示</Button>
      </Group>
      <Stack gap="lg">
        {recentSections(works, more).slice(0, SECTIONS).map((section) => <Section key={section.to} section={section} />)}
      </Stack>
    </section>
  );
}

function periodQuery({ from, to }: RecentSection): URLSearchParams {
  return new URLSearchParams({ datefield: "saved", datefrom: from, dateto: to });
}

function Section({ section }: { section: RecentSection }) {
  const navigate = useAppNavigate();
  const { from, to, works, cards, complete } = section;
  const day = (date: string) => DAY.format(parseDate(date));
  const name = dayName(to);
  const dates = from === to ? day(to) : `${day(from)} 〜 ${day(to)}`;
  const count = complete ? `${formatNumber(works.length)}作品` : null;
  return (
    <section aria-label={`${name && from === to ? name : dates}に保存した作品`}>
      <Group justify="space-between" wrap="nowrap" className="recent-day__head">
        <Text component="h3">{name && from === to ? <><b>{name}</b><span>{dates}</span></> : <b>{dates}</b>}</Text>
        {cards.length > SECTION_CARDS || !complete
          ? <Button variant="subtle" size="compact-sm" rightSection={<Icons.next size={IconSize.inline} />} onClick={() => navigate(`/library?${periodQuery(section)}`)}>{count ? `${count}をすべて表示` : "この期間をすべて表示"}</Button>
          : <Text component="span">{count}</Text>}
      </Group>
      <div className="work-grid">
        {cards.slice(0, SECTION_CARDS).map((group) => group.length === 1
          ? <WorkCard key={group[0].id} work={group[0]} />
          : <GroupCard key={group[0].id} works={group} section={section} />)}
      </div>
    </section>
  );
}

/** 続けて保存した、同じ作者の作品。 */
function GroupCard({ works, section }: { works: ShelfEntry[]; section: RecentSection }) {
  const navigate = useAppNavigate();
  const { complete } = section;
  const [first] = works;
  // 全部が同じシリーズなら、その名前で出す。違えば作者の名前で出す。
  const series = first.seriesTitle && works.every((work) => work.seriesTitle === first.seriesTitle) ? first.seriesTitle : null;
  const openAll = () => {
    const query = periodQuery(section);
    query.set("source", first.source);
    query.set("author", first.authorName);
    navigate(`/library?${query}`);
  };
  return (
    <Card className="work-card work-card--group" padding={0}>
      <WorkCardFrame
        cover={<WorkCover work={first} variant="card" className="work-card__cover" />}
        title={<ClippedTooltip label={series ?? first.authorName}><Text className="work-card__title identity-name line-clamp-1">{series ?? first.authorName}</Text></ClippedTooltip>}
        author={series ? <Text className="work-card__author identity-name">{first.authorName}</Text> : undefined}
        provider={<ProviderMark provider={first.source} compact />}
        match={(
          <ul className="work-group__titles">
            {works.slice(0, GROUP_TITLES).map((work) => (
              <li key={work.id}>
                <ClippedTooltip label={work.title}>
                  <UnstyledButton role="link" aria-label={`${work.title}を開く`} onClick={() => navigate(`/works/${work.id}`)}>
                    {series ? splitSeriesTitle(work.title, series).rest : work.title}
                  </UnstyledButton>
                </ClippedTooltip>
                <Text component="span">{formatNumber(work.textLength)}字</Text>
              </li>
            ))}
          </ul>
        )}
        facts={complete && <Text component="span" size="xs">合計 {formatNumber(works.reduce((sum, work) => sum + work.textLength, 0))}字</Text>}
        actions={<Button variant="subtle" size="compact-sm" rightSection={<Icons.next size={IconSize.inline} />} onClick={openAll}>{complete ? `${formatNumber(works.length)}作品を表示` : "すべて表示"}</Button>}
      />
    </Card>
  );
}
