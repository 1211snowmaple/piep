import type { ReactNode } from "react";
import { Alert, Avatar, Box, Button, Card, Divider, Group, Image, Pagination, SimpleGrid, Stack, Text, ThemeIcon } from "@mantine/core";
import { Icons, IconSize } from "@/lib/icons";
import { formatBytes, formatNumber } from "@/lib/format";

/** 作品の画面のタブ。 */
export type WorkTab = "overview" | "content" | "assets" | "history" | "json";

export function parseWorkTab(value: string | null): WorkTab {
  return value === "content" || value === "assets" || value === "history" || value === "json" ? value : "overview";
}

/**
 * The same controls the reader moves between source pages with.
 *
 * It is the same act on the same document, so it should not be a different
 * shape here - two wide buttons that could only step one page at a time, in a
 * novel that has forty of them.
 */
export function ContentPagination({ current, total, onChange }: { current: number; total: number; onChange: (page: number) => void }) {
  if (total <= 1) return null;
  return <Group justify="center" gap={6} wrap="nowrap" className="content-pagination">
    <Pagination total={total} value={current} onChange={onChange} siblings={1} boundaries={1} withEdges size="sm" radius="sm" />
    <Divider orientation="vertical" h={24} />
    <Text size="sm" fw={650} ff="monospace" c="dimmed">{current} / {total}</Text>
  </Group>;
}

export function Info({ label, value, icon }: { label: string; value: string; icon: React.ReactNode }) {
  return <Group wrap="nowrap" align="flex-start"><Avatar size="sm" variant="light" color="gray">{icon}</Avatar><Box><Text size="xs" c="dimmed">{label}</Text><Text size="sm" fw={650} mt={2}>{value}</Text></Box></Group>;
}

/**
 * 画像・添付の札の一枚。見本の作品と棚の作品で、同じ形に並べる。
 *
 * 名前は一行で先に出す。何のファイルかを見分けるのは名前で、札と並べて
 * 押しつぶすと切れるだけだった。
 */
export function AssetCard({ name, src, badges, bytes, type, onOpen }: {
  name: string;
  src: string | null;
  badges?: ReactNode;
  bytes: number;
  type: string;
  onOpen?: () => void;
}) {
  return <Card p={0} className={onOpen ? "asset-card surface--interactive" : "asset-card"} onClick={onOpen}>
    <Box className="asset-card__preview">
      {src ? <Image src={src} alt={name} className="asset-card__image" loading="lazy" decoding="async" /> : <ThemeIcon size={56} variant="light" color="gray"><Icons.file size={IconSize.feature} /></ThemeIcon>}
      {badges}
    </Box>
    <Stack gap={2} className="asset-card__meta">
      <Text size="xs" fw={650} className="asset-card__name" title={name}>{name}</Text>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Text size="10px" c="dimmed">{formatBytes(bytes)}</Text>
        <Text size="10px" c="dimmed" tt="uppercase">{type.split("/").pop()}</Text>
      </Group>
    </Stack>
  </Card>;
}

/** 画像・添付の札の並び。多いときは 80 件ずつ足していく。無ければその旨を出す。 */
export function AssetGrid({ total, shown, onShowMore, children }: {
  total: number;
  shown: number;
  onShowMore: () => void;
  children: ReactNode;
}) {
  if (total === 0) return <Alert color="gray" icon={<Icons.imageFile size={IconSize.action} />}>この版に画像・添付はありません。</Alert>;
  return <Stack gap="lg">
    <SimpleGrid cols={{ base: 2, sm: 3, lg: 4, xl: 5 }} spacing="md">{children}</SimpleGrid>
    {shown < total && <Group justify="center"><Button variant="default" onClick={onShowMore}>さらに表示（残り{formatNumber(total - shown)}件）</Button></Group>}
  </Stack>;
}
