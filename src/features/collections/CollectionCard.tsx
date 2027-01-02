import { CardReadButton } from "@/components/CardReadButton";
import { useOpenGroup } from "@/features/library/groupReading";
import { Badge, Card, Text } from "@mantine/core";
import { AppLink } from "@/app/router";
import { ClippedTooltip } from "@/components/ClippedTooltip";
import { CollectionCover } from "@/components/CollectionCover";
import { formatNumber, formatDateNumeric } from "@/lib/format";
import { EntityCardFrame, EntityRowFrame } from "@shared/ui/EntityCardFrame";
import type { ViewMode } from "@/lib/viewMode";
import type { WorkCollectionSummary } from "@/types/collections";

/**
 * 束をひとつ、ひと目で。ライブラリのタブと作者ページが共有する。
 *
 * 以前は表紙を受け取っておきながら描いていなかった。同じ画面に並ぶ作者と
 * シリーズのカードには表紙があるので、コレクションだけが文字の箱に見えていた。
 * 一覧の中で一種類だけ見え方が違うと、それは作りかけに見える。
 */
export function CollectionCard({ collection, view = "gallery", date = "updatedAt" }: { collection: WorkCollectionSummary; view?: ViewMode; /** 出す日付。並べ替えの根拠と同じ日にする。 */ date?: "createdAt" | "updatedAt" }) {
  const missing = collection.memberCount - collection.availableCount;
  const row = view === "compact";
  const openGroup = useOpenGroup();
  const Frame = row ? EntityRowFrame : EntityCardFrame;
  return (
    <Card
      component={AppLink}
      to={`/collections/${collection.id}`}
      withBorder
      p={0}
      data-view={view}
      className={row ? "work-row collection-card surface--interactive focus-card" : "collection-card surface--interactive focus-card"}
    >
      <Frame
        face={<CollectionCover collection={collection} variant="card" />}
        // 吹き出しは名前に付ける。カード全体に付けると、表紙の上でも日付の上でも同じ物が出るうえ、
        // 名前ではなくカードの中央——一つ上のカードの上——に浮かぶ。
        name={(
          <ClippedTooltip label={collection.name}>
            <Text fw={720} size="md" className="line-clamp-2 collection-card__name">{collection.name}</Text>
          </ClippedTooltip>
        )}
        description={collection.description && (
          <ClippedTooltip label={collection.description}>
            <Text size="xs" c="dimmed" className={row ? "collection-card__description" : "line-clamp-2 collection-card__description"}>{collection.description}</Text>
          </ClippedTooltip>
        )}
        facts={<>
          <b>{formatNumber(collection.memberCount)}作品</b>
          <span>{formatNumber(collection.totalTextLength)}字</span>
          <span>{formatDateNumeric(collection[date])}</span>
        </>}
        // 出自（続き物／テーマ）の紋は置かない。走査は続き物を順序付きで作るので、並べても
        // 片方がもう片方の言い換えになる。
        marks={<>
          {missing > 0 && <Badge size="sm" color="orange" variant="light">未保存 {formatNumber(missing)}</Badge>}
          <Badge size="sm" variant="light" color={collection.collectionKind === "ordered" ? "piep" : "gray"}>{collection.collectionKind === "ordered" ? "順序付き" : "順序なし"}</Badge>
        </>}
        action={collection.availableCount > 0 && <CardReadButton onRead={() => openGroup("collection", async () => collection.id, `/collections/${collection.id}`)} />}
      />
    </Card>
  );
}
