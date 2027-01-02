import type { ReactNode } from "react";
import { ActionIcon, Avatar, Badge, Button, Card, Indicator, Menu, Text, Title, Tooltip, UnstyledButton } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQueryClient } from "@tanstack/react-query";
import { AppLink, useAppNavigate } from "@/app/router";
import { useWorkspace } from "@/app/WorkspaceContext";
import { ActionBar } from "@/components/ActionBar";
import { ClippedTooltip } from "@/components/ClippedTooltip";
import { EpubQueueGlyph } from "@/components/EpubQueueGlyph";
import { NoImageMark } from "@/components/NoImageMark";
import { WorkCover } from "@/components/WorkCover";
import { forgetReadingPositions } from "@/features/library/readingShelf";
import { confirmRemoveWork } from "@/features/library/removeWork";
import { invalidateShelf, shelfEntry } from "@/features/library/shelf";
import { formatReadingTime } from "@/features/reader/ReaderNextUp";
import { contentTypeLabel, errorMessage, formatDate, formatNumber } from "@/lib/format";
import { splitSeriesTitle } from "@shared/workTitle";
import { Icons, IconSize } from "@/lib/icons";
import { getProvider, sourceUrl } from "@/lib/providers";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { openExternalUrl } from "@/services/openerApi";
import { shelfClearReadingPositions, shelfFileUrl, type ShelfNeighbors, type ShelfWork } from "@/services/shelfApi";

interface WorkHeroProps {
  work: ShelfWork;
  /** 作品の入ったシリーズでの位置。分からなければ出さない。 */
  order: ShelfNeighbors | null;
  pendingRevision: boolean;
  readOnly: boolean;
  checking: boolean;
  onCheck: () => void;
  onFavorite: () => void;
  /** 変えている間は、押した後の状態を見せて次の操作を待たせる。 */
  watching: boolean;
  watchingBusy: boolean;
  onWatching: (watching: boolean) => void;
  collectionCount: number;
  onCollection: () => void;
}

/**
 * 作品の画面の頭。どのタブでも同じ物を同じ場所に置く。
 *
 * 表紙の高さで全体の高さが決まり、長い題や印が増えたときだけ下へ伸びる。説明とタグは
 * ここに置かない。長い説明が頭に入ると、本文や履歴へ移っても毎回それを送って進むことになる。
 */
export function WorkHero({ work, order, pendingRevision, readOnly, checking, onCheck, onFavorite, watching, watchingBusy, onWatching, collectionCount, onCollection }: WorkHeroProps) {
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const { addToEpubQueue, removeFromEpubQueue, isQueuedForEpub } = useWorkspace();
  const entry = shelfEntry(work);
  const queued = isQueuedForEpub(work.id);
  const url = sourceUrl(work.provider, work.external_key, work.content_type, work.authorKey);
  const edited = work.edit_id !== null;
  const favoriteLabel = work.favorite ? "お気に入りから外す" : "お気に入りに追加";
  const watchLabel = watching ? "更新監視をオフにする" : "更新監視をオンにする";
  const queueLabel = queued ? "EPUBキューから外す" : "EPUBキューに追加";
  const collectionLabel = collectionCount ? `コレクション（${collectionCount}件に追加済み）` : "コレクションに追加";
  const forgetReading = async (mark: "reading" | "finished") => {
    try {
      await shelfClearReadingPositions([work.id], mark);
      forgetReadingPositions(work.id);
      await invalidateShelf(queryClient);
      notifications.show({ color: "piep", message: mark === "finished" ? "未読に戻しました" : "読みかけから外しました" });
    } catch (error) {
      notifications.show({ color: "red", title: mark === "finished" ? "未読に戻せません" : "読みかけから外せません", message: errorMessage(error) });
    }
  };
  return (
    <Card className="work-hero" padding={0}>
      <WorkCover work={entry} variant="detail" className="work-hero__cover" />
      <div className="work-hero__copy">
        <div className="work-hero__heading">
          {work.series_title && (
            <div className="work-hero__series">
              {work.seriesKey
                ? <AppLink className="work-hero__series-link" to={`/series/${encodeURIComponent(work.provider)}/${encodeURIComponent(work.seriesKey)}`}>{work.series_title}</AppLink>
                : <span>{work.series_title}</span>}
              {order && <Text component="span" size="xs" c="dimmed" className="work-hero__position">{formatNumber(order.position)} / {formatNumber(order.total)}話</Text>}
            </div>
          )}
          <Title order={1} className="work-hero__title" title={work.title}>{splitSeriesTitle(work.title, work.series_title).rest}</Title>
        </div>
        <div className="work-hero__toprow">
          <div className="work-hero__marks">
            <ClippedTooltip label={work.author_name}>
              <UnstyledButton
                className="work-hero__author-link"
                disabled={!work.authorKey}
                onClick={() => work.authorKey && navigate(`/people/${encodeURIComponent(work.provider)}/${encodeURIComponent(work.authorKey)}`)}
              >
                <Avatar src={shelfFileUrl(work.authorIconFile)} size={24} radius="xl" color="gray">{!work.authorIconFile && work.authorKey && getProvider(work.provider).hasProfileImages ? <NoImageMark /> : <Icons.person size={IconSize.inline} />}</Avatar>
                <span>{work.author_name}</span>
              </UnstyledButton>
            </ClippedTooltip>
            <ProviderMark provider={work.provider} compact />
            {pendingRevision && (
              <Tooltip label="取得元に未保存の改稿があります。保存せずに差分を確認">
                <Badge component={AppLink} to={`/works/${work.id}?tab=history&compare=pending`} color="yellow" variant="light" className="work-hero__mark-link">未保存の改稿</Badge>
              </Tooltip>
            )}
            {entry.reading && <span className="work-card__mark" data-tone={entry.reading === "reading" ? "reading" : undefined}>{entry.reading === "reading" ? "読みかけ" : "読了"}</span>}
            {edited && <Badge color="gray" variant="light">編集版</Badge>}
          </div>
          <div className="work-hero__utility">
            <ActionBar
              label="取得元"
              items={[
                { key: "check", label: "更新を確認", icon: Icons.checkNow, text: true, disabled: readOnly, loading: checking, onClick: onCheck },
                ...(url ? [
                  { key: "in-app", label: "アプリ内で開く", icon: Icons.inAppBrowser, onClick: () => navigate(`/save/${work.provider}?url=${encodeURIComponent(url)}`) },
                  { key: "browser", label: "ブラウザで開く", icon: Icons.externalLink, onClick: () => { void openExternalUrl(url); } },
                ] : []),
              ]}
            />
          </div>
        </div>
        <div className="work-hero__actionbar">
          <div className="work-hero__facts">
            <Fact>{contentTypeLabel(work.content_type)}</Fact>
            <Fact>公開 {formatDate(entry.sourceCreatedAt)}</Fact>
            <span className="work-hero__facts-break" />
            <Fact>{edited && "取得元 "}{formatNumber(work.text_length)}字</Fact>
            {work.text_length > 0 && <Fact>{formatReadingTime(work.text_length)}</Fact>}
            {work.media_count > 0 && <Fact>画像・添付 {formatNumber(work.media_count)}件</Fact>}
          </div>
          <div className="work-hero__actions">
            <Button className="work-hero__action work-hero__read" leftSection={<Icons.read size={IconSize.action} />} onClick={() => navigate(`/reader/${work.id}`)}>{entry.reading === "reading" ? "続きを読む" : "読む"}</Button>
            <Tooltip label={favoriteLabel}><ActionIcon className="work-hero__action" size={38} variant="default" style={work.favorite ? { "--ai-color": "var(--flag-favorite)", "--ai-bg": "var(--flag-favorite-bg)" } : undefined} aria-label={favoriteLabel} aria-pressed={work.favorite} disabled={readOnly} onClick={onFavorite}><Icons.favorite size={IconSize.action} fill={work.favorite ? "currentColor" : "none"} /></ActionIcon></Tooltip>
            <Tooltip label={watchLabel}><ActionIcon className="work-hero__action" size={38} variant="default" role="switch" aria-checked={watching} aria-label="更新監視" style={watching ? { "--ai-color": "var(--flag-watch)", "--ai-bg": "var(--flag-watch-bg)" } : undefined} disabled={readOnly || watchingBusy} onClick={() => onWatching(!watching)}><Icons.watch size={IconSize.action} /></ActionIcon></Tooltip>
            <span className="work-hero__gap" aria-hidden />
            <Tooltip label="編集"><ActionIcon className="work-hero__action" variant="default" size={38} aria-label="編集" onClick={() => navigate(`/editor/${work.id}`)}><Icons.edit size={IconSize.action} /></ActionIcon></Tooltip>
            <Tooltip label={collectionLabel}><Indicator disabled={!collectionCount} label={collectionCount} size={16} offset={3} color="gray"><ActionIcon className="work-hero__action" variant="default" size={38} aria-label={collectionLabel} aria-haspopup="dialog" disabled={readOnly} onClick={onCollection}><Icons.collection size={IconSize.action} /></ActionIcon></Indicator></Tooltip>
            <Menu position="bottom-end" withinPortal>
              <Menu.Target><Tooltip label={queued ? "その他（EPUBキューに追加済み）" : "その他"}><ActionIcon className="work-hero__action work-card__more" data-queued={queued || undefined} variant="default" size={38} aria-label="その他" disabled={readOnly}><Icons.more size={IconSize.action} /></ActionIcon></Tooltip></Menu.Target>
              <Menu.Dropdown>
                <Menu.Item leftSection={<EpubQueueGlyph queued={queued} size={IconSize.menu} />} onClick={() => queued ? removeFromEpubQueue(work.id) : addToEpubQueue(work.id)}>{queueLabel}</Menu.Item>
                {entry.reading && <Menu.Item leftSection={entry.reading === "finished" ? <Icons.undo size={IconSize.menu} /> : <Icons.hide size={IconSize.menu} />} onClick={() => { void forgetReading(entry.reading!); }}>{entry.reading === "finished" ? "未読に戻す" : "読みかけから外す"}</Menu.Item>}
                <Menu.Divider />
                <Menu.Item color="red" leftSection={<Icons.delete size={IconSize.menu} />} onClick={() => confirmRemoveWork(queryClient, { id: work.id, title: work.title }, () => navigate("/library", { replace: true }))}>ライブラリから外す</Menu.Item>
              </Menu.Dropdown>
            </Menu>
          </div>
        </div>
      </div>
    </Card>
  );
}

function Fact({ children }: { children: ReactNode }) {
  return <span className="work-hero__fact">{children}</span>;
}
