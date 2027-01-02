import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, Badge, Box, Button, Card, Group, Stack, Text, ThemeIcon, Title } from "@mantine/core";
import { useForm } from "@mantine/form";
import { useQuery } from "@tanstack/react-query";
import { Icons, IconSize, type LucideIcon } from "@/lib/icons";
import { useAppNavigate } from "@/app/router";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { SettingRow, SettingRows } from "@/components/SettingRow";
import { RuntimeNotice } from "@/components/RuntimeNotice";
import { formatBytes, formatNumber } from "@/lib/format";
import { getProvider } from "@/lib/providers";
import { shelfDashboard } from "@/services/shelfHealthApi";
import { searchShelf } from "@/features/library/shelf";
import type { DashboardCounts, FacetCount } from "@/types/library";
import { PROVIDER_BRANDS } from "@shared/brand/providers";
import { ContinueReading } from "./ContinueReading";
import { HomeStatus } from "./HomeStatus";
import { quickSaveSource } from "./quickSaveSource";
import { RecentWorks } from "./RecentWorks";

/** 測れないうちに出す数。 */
const UNMEASURED_TAGS = 24;
const TAG_MIN_WIDTH = 115;
const TAG_ROW_HEIGHT = 30;
const TAG_GAP = 6;
const TAG_MIN_COLUMNS = 3;

/** 最近の保存を引く数。日ごとに分け、同じ作者をまとめてから、入るだけ出す。 */
const RECENT_LIMIT = 60;

/** 一作も無いときの入口。保存・復元・サーバーのどれから始めるかを選べる。 */
function FirstSteps() {
  const navigate = useAppNavigate();
  return <Stack gap="md">
    <EmptyState
      icon={Icons.library}
      title="読みたい作品を保存しましょう"
      description="取得元に接続して、作品のページや一覧から選んで保存します。保存した作品は、通信が無くても読めます。"
      action={<Group justify="center" gap="xs">
        <Button leftSection={<Icons.collect size={IconSize.menu} />} onClick={() => navigate("/save/pixiv")}>pixivから保存</Button>
        <Button variant="default" leftSection={<Icons.collect size={IconSize.menu} />} onClick={() => navigate("/save/fanbox")}>FANBOXから保存</Button>
      </Group>}
    />
    <SettingRows label="ほかの始め方">
      <SettingRow label="バックアップから復元" description="ほかの PC で使っていたライブラリを、バックアップから戻します" control={<Button variant="default" onClick={() => navigate("/settings?section=library")}>復元の設定を開く</Button>} />
      <SettingRow label="サーバーに接続" description="保存した作品を、携帯で読めるようにします" control={<Button variant="default" onClick={() => navigate("/settings?section=server")}>サーバーの設定を開く</Button>} />
    </SettingRows>
  </Stack>;
}

export default function DashboardPage() {
  // 数も最近の保存も棚から出す（一覧と同じ棚）。
  const summary = useQuery({
    queryKey: ["dashboard"],
    queryFn: async () => {
      const [counts, recent] = await Promise.all([
        shelfDashboard(),
        searchShelf({ sortBy: "saved", sortOrder: "desc", limit: RECENT_LIMIT }),
      ]);
      return { ...counts, recentWorks: recent.items, moreWorks: recent.nextCursor !== null };
    },
  });
  const chartData = useMemo(() => buildTrend(summary.data?.monthlySaves ?? []), [summary.data]);
  const data = summary.data;

  return (
    <div className="page page--contained dashboard-page">
      <Stack gap="lg">
        <Title order={1} className="visually-hidden">ホーム</Title>
        <RuntimeNotice />
        {/* 棚を読んでいる間も、読めなかったときも、同じ所から保存と確認ができる。 */}
        <div className="home-top"><QuickSave /><HomeStatus /></div>
        {summary.isLoading ? <LoadingState label="ホームを準備しています" />
          : !data ? <ErrorState error={summary.error} retry={() => summary.refetch()} />
            : data.recentWorks.length === 0
              ? <FirstSteps />
              : <>
                <ContinueReading />
                <div className="home-main">
                  <RecentWorks works={data.recentWorks} more={data.moreWorks} />
                  <Statistics data={data} months={chartData} />
                </div>
              </>}
      </Stack>
    </div>
  );
}

/** URL を貼って、保存の画面へ進む。 */
function QuickSave() {
  const navigate = useAppNavigate();
  const form = useForm({
    mode: "uncontrolled",
    initialValues: { url: "" },
    validate: { url: (value) => quickSaveSource(value) ? null : "pixiv.netまたはfanbox.ccのURLを入力してください" },
  });
  const error = form.errors.url;
  return (
    <form
      className="quick-save"
      onSubmit={form.onSubmit(({ url }) => {
        const source = quickSaveSource(url);
        if (source) navigate(`/save/${source}?url=${encodeURIComponent(url.trim())}`);
      })}
    >
      <div className="quick-save__field" data-error={error ? true : undefined}>
        <Icons.link size={IconSize.action} aria-hidden />
        <input key={form.key("url")} placeholder="保存する作品・シリーズ・作者のURLを貼り付け" aria-label="保存するページのURL" aria-invalid={Boolean(error)} aria-describedby={error ? "dashboard-save-url-error" : undefined} {...form.getInputProps("url")} />
        <Button type="submit" size="xs" variant="default">保存候補を見る</Button>
      </div>
      {error && <Text id="dashboard-save-url-error" role="alert" size="xs" c="red" mt={4}>{error}</Text>}
    </form>
  );
}

function Statistics({ data, months }: { data: DashboardCounts; months: TrendMonth[] }) {
  const navigate = useAppNavigate();
  return (
    <section aria-labelledby="home-stats" className="home-stats">
      <Title order={2} id="home-stats">ライブラリの統計</Title>
      {/* 各タイルは、数えた内容で絞り込んだライブラリを開く。数字と行き先が一致する。 */}
      <div className="home-stats__tiles">
        <StatCard icon={Icons.database} label="保存作品" value={formatNumber(data.stats.totalWorks)} hint={`pixiv ${formatNumber(data.stats.pixivCount)}・FANBOX ${formatNumber(data.stats.fanboxCount)}`} color="#0d86f4" onClick={() => navigate("/library")} />
        <StatCard icon={Icons.storage} label="使用容量" value={formatBytes(data.stats.totalSizeBytes)} hint={`${formatNumber(data.stats.totalAssets)}件の画像・添付`} color="#31b497" onClick={() => navigate("/library?sort=size")} />
        <StatCard icon={Icons.favorite} label="お気に入り" value={formatNumber(data.favoriteCount)} hint="すぐ読み返せる作品" color="#ef5b78" onClick={() => navigate("/library?favorite=1")} />
        {/* 監視は作品ではなく作者とシリーズ単位なので、作品ごとの印を数えるとほぼ常に 0 になる。 */}
        <StatCard icon={Icons.updates} label="更新監視" value={formatNumber(data.updateTargetCount)} hint="作者・シリーズを監視中" color="#86b918" onClick={() => navigate("/updates")} />
      </div>
      <div className="home-stats__panels">
        <Card p="lg" className="dashboard-trend-card">
          <Group justify="space-between" mb="md">
            <Box>
              <Text fw={700}>保存の推移</Text>
              {/* 件数は棒に並んだ月の合計。棚全体の数は下の「全期間の内訳」にある。 */}
              <Text size="xs" c="dimmed" mt={3}>直近{months.length}か月・{formatNumber(months.reduce((sum, month) => sum + month.total, 0))}件</Text>
            </Box>
            <Group gap="md">
              {[PROVIDER_BRANDS.pixiv, PROVIDER_BRANDS.fanbox].map(({ label, chart }) => (
                <TrendLegend key={label} color={chart.legendColor} label={label} />
              ))}
            </Group>
          </Group>
          <SourceTrend months={months} breakdown={data.sourceBreakdown} total={data.stats.totalWorks} />
        </Card>
        <Card p="lg" className="dashboard-tags-card">
          <Text fw={700} mb="sm">よく使うタグ</Text>
          {data.topTags.length === 0
            ? <Text size="sm" c="dimmed">作品を保存すると、付いているタグが多い順に並びます。</Text>
            : <TopTags tags={data.topTags} />}
        </Card>
      </div>
    </section>
  );
}

/**
 * よく使うタグ。隣の「保存の推移」と同じ高さまで、入る分だけ並べる。入らないタグは切らずに出さない
 * （見えない釦に Tab で止まらないよう、置いてから隠すこともしない）。
 */
function TopTags({ tags }: { tags: FacetCount[] }) {
  const navigate = useAppNavigate();
  const box = useRef<HTMLDivElement>(null);
  const [grid, setGrid] = useState({ columns: TAG_MIN_COLUMNS, count: UNMEASURED_TAGS });
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => {
      if (!element.clientWidth) return;
      const fit = (length: number, size: number) => Math.floor((length + TAG_GAP) / (size + TAG_GAP));
      const columns = Math.max(TAG_MIN_COLUMNS, fit(element.clientWidth, TAG_MIN_WIDTH));
      const count = columns * Math.max(1, fit(element.clientHeight, TAG_ROW_HEIGHT));
      setGrid((old) => old.columns === columns && old.count === count ? old : { columns, count });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={box} className="dashboard-tags" style={{ gridTemplateColumns: `repeat(${grid.columns}, minmax(0, 1fr))`, gridAutoRows: TAG_ROW_HEIGHT, gap: TAG_GAP }}>
      {tags.slice(0, grid.count).map((tag) => (
        <Badge
          className="dashboard-tag"
          key={tag.name}
          variant="light"
          color="gray"
          component="button"
          title={`${tag.name}（${formatNumber(tag.count)}件）`}
          onClick={() => navigate(`/library?q=${encodeURIComponent(tag.name)}`)}
        >
          <span className="dashboard-tag__name">{tag.name}</span>
          <span className="dashboard-tag__count">{formatNumber(tag.count)}</span>
        </Badge>
      ))}
    </div>
  );
}

function StatCard({ icon: Icon, label, value, hint, color, onClick }: { icon: LucideIcon; label: string; value: string; hint: string; color: string; onClick: () => void }) {
  return (
    <Card component="button" type="button" className="stat-card" style={{ "--stat-accent": color }} onClick={onClick}>
      <Group justify="space-between" align="flex-start"><Text size="sm" c="dimmed" fw={600}>{label}</Text><ThemeIcon variant="light" color="gray"><Icon size={17} style={{ color }} /></ThemeIcon></Group>
      <Text className="stat-card__value" fz="20px" fw={760} mt={2} lts="-0.035em" ta="center">{value}</Text>
      <Box className="stat-card__hint-row"><Text size="xs" c="dimmed" mt={2} className="line-clamp-1" ta="center">{hint}</Text><Icons.forward className="stat-card__arrow" size={14} /></Box>
    </Card>
  );
}

interface TrendMonth { key: string; label: string; total: number; pixiv: number; fanbox: number; other: number }

/**
 * API は保存のある月だけを返すので、固定の格子にそのまま入れると、空のグラフに棒が
 * 1 本だけ取り残された。代わりに連続した月の並びを組み直す。最初に保存のある月から始め、
 * 12 か月より前には遡らず、必ず今月で終える。空の月は本当の空白として読める。
 */
function buildTrend(points: { bucket: string; count: number; pixivCount: number; fanboxCount: number }[]): TrendMonth[] {
  if (!points.length) return [];
  const toIndex = (bucket: string) => {
    const [year, month] = bucket.split("-").map(Number);
    return year * 12 + (month - 1);
  };
  const now = new Date();
  const current = now.getFullYear() * 12 + now.getMonth();
  const earliest = Math.min(...points.map((point) => toIndex(point.bucket)));
  const start = Math.max(earliest, current - 11);
  const byIndex = new Map(points.map((point) => [toIndex(point.bucket), point]));
  const months: TrendMonth[] = [];
  for (let index = start; index <= current; index += 1) {
    const point = byIndex.get(index);
    const year = Math.floor(index / 12);
    const month = index % 12;
    months.push({
      key: `${year}-${month}`,
      label: `${month + 1}月`,
      total: point?.count ?? 0,
      pixiv: point?.pixivCount ?? 0,
      fanbox: point?.fanboxCount ?? 0,
      other: point ? Math.max(0, point.count - point.pixivCount - point.fanboxCount) : 0,
    });
  }
  return months;
}

/**
 * ひと月の保存数を、全期間の内訳と同じ形にする。
 *
 * pixiv と FANBOX は 0 件でも残す。棒の上を動くあいだに下の行が跳ねないように。
 */
function monthBreakdown(month: TrendMonth): { source: string; count: number }[] {
  return [
    { source: "pixiv", count: month.pixiv },
    { source: "fanbox", count: month.fanbox },
    ...(month.other > 0 ? [{ source: "その他", count: month.other }] : []),
  ];
}

/**
 * 棒は月ごとの形を見せ、ひと月の pixiv と FANBOX の正確な数は下の内訳の行に出す。
 *
 * 内訳の行は、どの月も選んでいなければ全期間を示す。12本の棒それぞれに二つの数を
 * 書く幅は無いので、詳しい数はもともと場所のあるところへ置く。
 */
function SourceTrend({ months, breakdown, total }: { months: TrendMonth[]; breakdown: { source: string; count: number }[]; total: number }) {
  const [hovered, setHovered] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const active = months.find((month) => month.key === (hovered ?? pinned));
  return (
    <>
      <DownloadTrend
        data={months}
        activeKey={active?.key ?? null}
        pinnedKey={pinned}
        onHover={setHovered}
        onPin={(key) => setPinned((current) => current === key ? null : key)}
      />
      <SourceComposition
        month={active ? `${active.label}の内訳・${formatNumber(active.total)}件` : null}
        breakdown={active ? monthBreakdown(active) : breakdown}
        total={active ? active.total : total}
      />
    </>
  );
}

function DownloadTrend({ data, activeKey, pinnedKey, onHover, onPin }: {
  data: TrendMonth[];
  activeKey: string | null;
  pinnedKey: string | null;
  onHover: (key: string | null) => void;
  onPin: (key: string) => void;
}) {
  const maximum = Math.max(1, ...data.map((item) => item.total));
  return (
    <Box
      className="download-trend"
      style={{ "--trend-columns": data.length } as React.CSSProperties}
      data-dense={data.length > 6 || undefined}
      data-active={activeKey !== null || undefined}
      role="group"
      aria-label="月別の保存数"
      onMouseLeave={() => onHover(null)}
    >
      {data.map((item) => (
        <Box
          component="button"
          type="button"
          className="download-trend__column"
          key={item.key}
          data-empty={item.total === 0 || undefined}
          data-active={item.key === activeKey || undefined}
          aria-pressed={item.key === pinnedKey}
          aria-label={`${item.label} ${formatNumber(item.total)}件（pixiv ${formatNumber(item.pixiv)}件、FANBOX ${formatNumber(item.fanbox)}件）`}
          onMouseEnter={() => onHover(item.key)}
          onFocus={() => onHover(item.key)}
          onBlur={() => onHover(null)}
          onClick={() => onPin(item.key)}
        >
          <Text size="xs" fw={700} c="dimmed">{item.total ? formatNumber(item.total) : ""}</Text>
          <Box className="download-trend__track" aria-hidden>
            {item.total > 0 && (
              <Box className="download-trend__stack" style={{ height: `${Math.max(6, item.total / maximum * 100)}%` }}>
                {item.other > 0 && <Box className="download-trend__segment" data-source="other" style={{ flexGrow: item.other }} />}
                {item.fanbox > 0 && <Box className="download-trend__segment" data-source="fanbox" style={{ flexGrow: item.fanbox }} />}
                {item.pixiv > 0 && <Box className="download-trend__segment" data-source="pixiv" style={{ flexGrow: item.pixiv }} />}
              </Box>
            )}
          </Box>
          <Text size="xs" c="dimmed" className="download-trend__label">{item.label}</Text>
        </Box>
      ))}
    </Box>
  );
}

/**
 * 記録が 1〜2 か月では傾向を描けないので、空の軸に棒を 1 本置くのではなく、
 * ライブラリの実際の内訳を見せる。
 */
function SourceComposition({ month, breakdown, total }: { month: string | null; breakdown: { source: string; count: number }[]; total: number }) {
  // 月を選んでいるときは 0 の行も残し、ライブラリ全体では持っている取得元だけを並べる。
  const items = month ? breakdown : breakdown.filter((item) => item.count > 0);
  if (!items.length) return <Alert color="gray">まだ保存された作品がありません。</Alert>;
  return (
    <Stack gap="sm" className="source-summary">
      {/* 常に専用の行に出す。ライブラリ全体と 1 か月を切り替えてもカードの高さが変わらない。 */}
      <Text size="xs" c="dimmed" ta="center" aria-live="polite">{month ?? "全期間の内訳"}</Text>
      <Box className="source-composition" role="img" aria-label={items.map((item) => `${item.source} ${item.count}件`).join("、")}>
        {items.filter((item) => item.count > 0).map((item) => (
          <Box key={item.source} className="source-composition__segment" data-source={item.source} style={{ flexGrow: item.count }} />
        ))}
      </Box>
      <Group gap="lg" justify="center">
        {items.map((item) => (
          <Group key={item.source} gap={7} wrap="nowrap">
            <Box className="source-composition__dot" data-source={item.source} />
            <Text size="sm" fw={650}>{getProvider(item.source).label}</Text>
            <Text size="sm" c="dimmed">{formatNumber(item.count)}件・{Math.round(item.count / Math.max(1, total) * 100)}%</Text>
          </Group>
        ))}
      </Group>
    </Stack>
  );
}

function TrendLegend({ color, label }: { color: string; label: string }) {
  return <Group gap={5} wrap="nowrap"><Box w={8} h={8} bdrs="xs" style={{ background: color }} /><Text size="10px" c="dimmed">{label}</Text></Group>;
}
