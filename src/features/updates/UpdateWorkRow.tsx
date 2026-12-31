import type { ReactNode } from "react";
import { Badge, Checkbox } from "@mantine/core";
import { DetailedStatusBadge } from "@/components/DetailedStatusBadge";
import { ProviderMark } from "@shared/ui/ProviderMark";
import type { UpdateWorkMetadata as Metadata } from "@/services/updateJobApi";
import { UpdateWorkLinks } from "./UpdateWorkLinks";
import { UpdateWorkMetadata } from "./UpdateWorkMetadata";

/**
 * 候補・保留の一作品。候補・保留・確認の結果で同じ行を使う。
 *
 * 題名は切らずに折り返す。同じ連載の続きが並ぶので、一行で切るとどれも同じ文字になり、
 * どれを保存するのか決められない。
 */
export function UpdateWorkRow({ source, sourceId, workId, title, metadata, fallback, kind, status, detail, select, end }: {
  source?: string | null;
  sourceId?: string | null;
  workId?: string | null;
  title: string;
  metadata?: Metadata;
  /** 作者や日時がまだ取れていないときに出す文。 */
  fallback?: string;
  kind?: { label: string; color: string } | null;
  status?: { label: string; color: string } | null;
  /** 状態の札を押すと読める理由。 */
  detail?: string | null;
  select?: { label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void };
  /** 右端に足す操作。 */
  end?: ReactNode;
}) {
  return (
    <li className="update-work" data-selected={select?.checked || undefined}>
      {select && <Checkbox checked={select.checked} disabled={select.disabled} aria-label={select.label} onChange={(event) => select.onChange(event.currentTarget.checked)} />}
      {source && <ProviderMark provider={source} compact />}
      <div className="update-work__copy">
        <p className="update-work__title">{title}</p>
        <div className="update-work__facts">
          {kind && <Badge size="sm" variant="light" color={kind.color}>{kind.label}</Badge>}
          {status && <DetailedStatusBadge title={title} {...status} detail={detail} />}
          <UpdateWorkMetadata metadata={metadata} fallback={fallback} />
        </div>
      </div>
      <div className="update-work__actions">
        {source && sourceId && <UpdateWorkLinks source={source} sourceId={sourceId} workId={workId} title={title} />}
        {end}
      </div>
    </li>
  );
}
