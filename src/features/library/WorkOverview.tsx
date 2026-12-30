import type { MouseEventHandler, ReactNode } from "react";
import { Badge, Button, Card, Group, Text } from "@mantine/core";
import { AppLink } from "@/app/router";
import { ExpandableText } from "@/components/ExpandableText";
import { shelfEntry } from "@/features/library/shelf";
import { formatBytes, formatDate, formatFreshness } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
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
      <Row label="公開日">{formatDate(entry.sourceCreatedAt, true)}</Row>
      {updated && <Row label="最終更新">{formatDate(updated, true)}</Row>}
      <Row label="最終保存">{formatDate(entry.savedAt, true)}</Row>
      <Row label="最終確認">{work.lastCheckedAt ? formatFreshness(new Date(work.lastCheckedAt).toISOString()) : "まだ確認していません"}</Row>
      <Row label="バージョン">v{version}</Row>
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

/** 説明とタグを左に、作品情報を右に置く面。 */
export function WorkOverview({ work, version, captionHtml, onLink, collections }: {
  work: ShelfWork;
  /** 今の版の番号。 */
  version: number;
  captionHtml: string;
  onLink: MouseEventHandler<HTMLDivElement>;
  collections: { id: string | number; name: string }[];
}) {
  return (
    <Card className="work-overview" padding={0}>
      <div className="work-overview__copy">
        {captionHtml
          ? <ExpandableText className="work-caption" lines={5} label="キャプション" html={captionHtml} onClick={onLink} />
          : <Text size="sm" c="dimmed">キャプションはありません</Text>}
        {work.tags.length > 0 && <Group gap={8}>{work.tags.map((tag) => <Badge key={tag} size="md" variant="light" color="gray" component={AppLink} className="work-hero__tag" to={`/library?q=${encodeURIComponent(`tag:${tag}`)}`}>#{tag}</Badge>)}</Group>}
      </div>
      <WorkInfo work={work} version={version} collections={collections} />
    </Card>
  );
}

/** 本文の状態についての知らせ。一行に収め、次にすることを右に置く。 */
export function WorkNotice({ tone = "info", title, children, actions }: { tone?: "info" | "warning"; title: string; children?: ReactNode; actions?: ReactNode }) {
  const Icon = tone === "warning" ? Icons.warning : Icons.help;
  return (
    <Card className="work-notice" padding={0} data-tone={tone}>
      <Icon size={IconSize.action} className="work-notice__icon" aria-hidden />
      <Text size="sm" className="work-notice__copy"><b>{title}</b>{children && <span>{children}</span>}</Text>
      {actions && <div className="work-notice__actions">{actions}</div>}
    </Card>
  );
}

export function NoticeButton({ icon: Icon, children, ...props }: { icon?: (typeof Icons)[keyof typeof Icons]; children: ReactNode; loading?: boolean; disabled?: boolean; onClick: () => void }) {
  return <Button size="xs" variant="default" leftSection={Icon && <Icon size={IconSize.menu} />} {...props}>{children}</Button>;
}
