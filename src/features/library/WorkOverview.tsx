import { useMemo, type MouseEventHandler, type ReactNode } from "react";
import { Badge, Card, Group } from "@mantine/core";
import { AppLink } from "@/app/router";
import { ExpandableText } from "@/components/ExpandableText";
import { shelfEntry } from "@/features/library/shelf";
import { formatBytes, formatFreshness, formatDateTime } from "@/lib/format";
import type { ShelfWork } from "@/services/shelfApi";

/** 名前を左、値を右端に置く一行。 */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return <div className="work-info__row"><dt>{label}</dt><dd>{children}</dd></div>;
}

/** 日付・版・容量などの一覧。作品の画面と、読む画面の「作品情報」で同じ物を使う。 */
export function WorkInfo({ work, version = work.version_number, collections = [] }: { work: ShelfWork; version?: number; collections?: { id: string | number; name: string }[] }) {
  const entry = shelfEntry(work);
  const updated = entry.sourceUpdatedAt && entry.sourceUpdatedAt !== entry.sourceCreatedAt ? entry.sourceUpdatedAt : null;
  return (
    <dl className="work-info" aria-label="作品情報">
      <Row label="公開日">{formatDateTime(entry.sourceCreatedAt)}</Row>
      {updated && <Row label="最終更新">{formatDateTime(updated)}</Row>}
      <Row label="最終保存">{formatDateTime(entry.savedAt)}</Row>
      <Row label="最終確認">{work.lastCheckedAt ? formatFreshness(work.lastCheckedAt) : "まだ確認していません"}</Row>
      <Row label="版">第{version}版</Row>
      <Row label="容量">{formatBytes(work.logical_size)}</Row>
      <Row label="作品ID">{work.external_key}</Row>
      {collections.length > 0 && (
        <Row label="コレクション">
          {collections.map((collection) => <AppLink key={collection.id} className="work-info__link" to={`/collections/${collection.id}`}>{collection.name}</AppLink>)}
        </Row>
      )}
    </dl>
  );
}

/** 前後の空行を落とし、空行の連なりを一つに詰める。取得元では飾りの改行が何十行も続くことがある。 */
function tidyCaption(html: string): string {
  const gap = "(?:\\s|&nbsp;|\u3000|<br\\s*/?>)";
  return html
    .replace(new RegExp(`^${gap}+|${gap}+$`, "gi"), "")
    .replace(new RegExp(`<br\\s*/?>${gap}*<br\\s*/?>${gap}*<br\\s*/?>`, "gi"), "<br><br>");
}

/**
 * 説明とタグの下に、作品情報を並べる面。
 *
 * 説明は一行のことも、更新の知らせが何百行も続くことも、全く無いこともある。横に並べると、
 * 短い説明の周りに情報の表の高さだけ空きができる。縦に重ね、中身の量だけの高さにする。
 * 無い説明やタグのために空きを取らない。
 */
export function WorkOverview({ work, version, captionHtml, onLink, collections }: {
  work: ShelfWork;
  /** 今の版の番号。 */
  version: number;
  captionHtml: string;
  onLink: MouseEventHandler<HTMLDivElement>;
  collections: { id: string | number; name: string }[];
}) {
  const caption = useMemo(() => tidyCaption(captionHtml), [captionHtml]);
  const hasCopy = Boolean(caption) || work.tags.length > 0;
  return (
    <Card className="work-overview" padding={0}><div className="work-overview__body" data-copy={hasCopy || undefined}>
      {hasCopy && <div className="work-overview__copy">
        {caption && <ExpandableText className="work-caption" lines={5} label="説明" html={caption} onClick={onLink} />}
        {work.tags.length > 0 && <Group gap={8}>{work.tags.map((tag) => <Badge key={tag} size="md" variant="light" color="gray" component={AppLink} className="work-hero__tag" to={`/library?q=${encodeURIComponent(`tag:${tag}`)}`}>#{tag}</Badge>)}</Group>}
      </div>}
      <WorkInfo work={work} version={version} collections={collections} />
    </div></Card>
  );
}
