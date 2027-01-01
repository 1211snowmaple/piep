import { ActionIcon, Avatar, Badge, Box, Card, Text, Tooltip } from "@mantine/core";
import { Icons, IconSize } from "@/lib/icons";
import { ClippedTooltip } from "@/components/ClippedTooltip";
import { NoImageMark } from "@/components/NoImageMark";
import { useAppNavigate } from "@/app/router";
import { getProvider } from "@/lib/providers";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { formatNumber, formatDateNumeric } from "@/lib/format";
import { getAssetUrl } from "@/services/dbApi";
import { shelfFileUrl } from "@/services/shelfApi";
import { EntityCardFrame } from "@shared/ui/EntityCardFrame";
import { WorkCover } from "@/components/WorkCover";
import type { ViewMode } from "@/lib/viewMode";
import type { EntityFacet } from "@/types/library";

/**
 * 追いかけているかどうか。
 *
 * 「登録していない」と「登録して止めている」は別の決定なので、別の言葉に
 * する。未登録には印を出さない - 無い状態に印は要らない。
 */
export type EntityWatchState = "watching" | "paused" | null;

function watchTooltip(watch: EntityWatchState, kind: "person" | "series"): string {
  const noun = kind === "person" ? "この作者" : "このシリーズ";
  if (watch === "watching") return `${noun}の更新監視をオフにする`;
  if (watch === "paused") return `${noun}の更新監視をオンにする（いまは停止中）`;
  return `${noun}の更新監視をオンにする`;
}

/** 変えられないときの文言。押したら何が起きるかでなく、いまの状態を言う。 */
function watchStateText(watch: EntityWatchState, kind: "person" | "series"): string {
  const noun = kind === "person" ? "この作者" : "このシリーズ";
  if (watch === "watching") return `${noun}は更新監視中`;
  if (watch === "paused") return `${noun}の更新監視は停止中`;
  return `${noun}は更新監視していません`;
}

export function EntityCard({ entity, kind, selectionMode = false, selected = false, onSelect, watch = null, onToggleWatch, watchHint, view = "gallery" }: {
  entity: EntityFacet;
  kind: "person" | "series";
  selectionMode?: boolean;
  selected?: boolean;
  /** entity を受け取るので、一覧は全カードで 1 つの handler を使い回せる。 */
  onSelect?: (entity: EntityFacet, selected: boolean) => void;
  watch?: EntityWatchState;
  /** 追いかけるかどうかを、その場で切り替える。 */
  onToggleWatch?: (entity: EntityFacet, next: boolean) => void;
  /** 変えられない理由。渡すと監視のボタンは状態だけを見せ、押せない（場所と幅は変えない）。 */
  watchHint?: string;
  view?: ViewMode;
}) {
  const navigate = useAppNavigate();
  const route = kind === "person" ? "people" : "series";
  // 人物の丸に入れてよいのはプロフィール画像だけ。表紙へ落ちてはいけない。
  //
  // FANBOX の表紙は題字を組んだ横長の一枚で、64pxの丸に切ると題字の
  // 真ん中の数文字だけが残る。プロフィール画像を置いていない作者ほど
  // 表紙は凝っているので、一覧に並ぶのは読めない切れ端ばかりになっていた。
  // 詳細画面は最初から icon だけを見ており、同じ作者が画面によって
  // 別の顔になっていた。シリーズの枠は表紙を出す場所なので今までどおり。
  // 棚の画像はファイルの識別子。`shelfFileUrl` で URL にする。
  const asset = (path: string | null | undefined) => entity.shelf === true ? shelfFileUrl(path) : getAssetUrl(path);
  const icon = asset(kind === "person" ? entity.iconPath : entity.iconPath ?? entity.coverPath);
  // 保存元が画像を持ちうるのに、この人は置いていない。「まだ無い」ではなく
  // 「置いていない」なので、保存元と同じく一枚の絵で示す。
  //
  // 人物だけ。あの一枚はプロフィール画像の代わりであって、縦長のシリーズ表紙枠
  // に敷くと文字が切れる。シリーズは今までどおり記号のまま。
  const noImage = kind === "person" && !icon && getProvider(entity.source).hasProfileImages;
  // シリーズの banner は cover_path そのもの - 左の表紙枠に出ているのと
  // 同じ一枚である。同じ絵を一枚のカードに二度置いても、意味は増えない。
  // 人物の banner はアバターとは別のプロフィール背景なので、そちらは残す。
  const banner = kind === "person" ? asset(entity.bannerPath) : null;
  const open = () => navigate(`/${route}/${encodeURIComponent(entity.source)}/${encodeURIComponent(entity.sourceKey)}`);
  // 作品と同じく選択モードは排他。カード全体がリンクをたどらず選択になるので、
  // 押して意図しないことが起きない。
  const activate = () => selectionMode ? onSelect?.(entity, !selected) : open();
  const row = view === "compact";
  // 紹介が無ければ作品の題を出す。何の題かを名乗り、紹介文と読み違えないようにする。
  const sample = entity.sampleTitle ? `${kind === "person" ? "最新作" : "最初の作品"}：${entity.sampleTitle}` : null;
  const description = row ? null : entity.description || sample;
  const recent = kind === "person" && !row ? entity.recentWorks ?? [] : [];
  return (
    <Card
      p={0}
      className="entity-card surface--interactive focus-card"
      data-kind={kind}
      data-view={view}
      data-selection-mode={selectionMode || undefined}
      data-selected={selectionMode && selected || undefined}
      onClick={activate}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(); }
      }}
      tabIndex={0}
      role={selectionMode ? "button" : "link"}
      aria-pressed={selectionMode ? selected : undefined}
      aria-label={selectionMode ? `${entity.displayName}を${selected ? "選択解除" : "選択"}` : `${entity.displayName}を開く`}
    >
      {/* 選ぶ場所はカード全体。印は中央に大きく置く - 隅の小さな丸は
          「押せる場所」として狙う必要があり、選んだかどうかも遠目に
          分からなかった。膜がかかること自体が「いまは選ぶモードだ」を伝える。 */}
      {selectionMode && (
        <span className="card-select" data-checked={selected || undefined} aria-hidden>
          <span className="card-select__ring">
            <Icons.confirm size={IconSize.nav} strokeWidth={3} />
          </span>
        </span>
      )}
      {banner && !row && (
        <Box className="entity-card__banner" aria-hidden>
          <img src={banner} alt="" loading="lazy" decoding="async" />
          <Box className="entity-card__wash" />
        </Box>
      )}
      <EntityCardFrame
        row={row}
        face={kind === "person"
          ? <Avatar src={icon} color="piep" size={row ? 40 : 56} radius="xl" className="entity-avatar" imageProps={{ loading: "lazy", decoding: "async" }}>{noImage ? <NoImageMark /> : <Icons.person size={row ? IconSize.nav : IconSize.feature} />}</Avatar>
          : <Box className="entity-card__series-cover">{icon ? <img src={icon} alt="" loading="lazy" decoding="async" /> : <Icons.series size={row ? IconSize.nav : IconSize.feature} />}</Box>}
        // 長い名前ほど見分けが要る。名前は切らずに折り返す。
        name={(
          <ClippedTooltip label={entity.displayName}>
            <Text fw={700} className="identity-name">{entity.displayName}</Text>
          </ClippedTooltip>
        )}
        provider={<ProviderMark provider={entity.source} compact />}
        author={kind === "series" && entity.authorName && <Text size="xs" c="dimmed" className="identity-name">{entity.authorName}</Text>}
        description={description && (
          <ClippedTooltip label={description}>
            <Text size="xs" c="dimmed" className="line-clamp-2 entity-card__description">{description}</Text>
          </ClippedTooltip>
        )}
        marks={(Boolean(entity.unsavedCount) || (kind === "series" && entity.isConcluded != null)) && <>
          {Boolean(entity.unsavedCount) && <Badge variant="light" size="sm" color="orange">未保存 {formatNumber(entity.unsavedCount!)}</Badge>}
          {entity.isConcluded != null && <Badge variant="light" size="sm" color={entity.isConcluded ? "gray" : "piep"}>{entity.isConcluded ? "完結" : "連載中"}</Badge>}
        </>}
        recent={recent.length > 0 && recent.map((work) => <WorkCover key={`${work.source}:${work.sourceId}`} work={work} variant="compact" />)}
        facts={<>
          <b>{formatNumber(entity.count)}{kind === "series" ? "話" : "作品"}</b>
          {Boolean(entity.totalTextLength) && <span>{formatNumber(entity.totalTextLength!)}字</span>}
          <span>最終保存 {formatDateNumeric(entity.latestSavedAt)}</span>
        </>}
        // 追いかけるかどうかはこちらの決めごとなので、作品カードと同じ場所・同じ色のボタンにする。
        action={!selectionMode && (onToggleWatch || watchHint) && (
          <Tooltip label={watchHint ? `${watchStateText(watch, kind)}（${watchHint}）` : watchTooltip(watch, kind)}>
            <ActionIcon
              className="entity-card__watch"
              variant="subtle"
              size={28}
              data-state={watch ?? "off"}
              // 押せない形でも吹き出しは出し、押してもカードを開かない（disabled だと押した位置の
              // 下のカードへ抜ける）。
              data-disabled={watchHint ? true : undefined}
              aria-disabled={watchHint ? true : undefined}
              aria-label={watchHint ? `${watchStateText(watch, kind)}（${watchHint}）` : watchTooltip(watch, kind)}
              aria-pressed={watch === "watching"}
              onClick={(event) => { event.stopPropagation(); if (!watchHint) onToggleWatch?.(entity, watch !== "watching"); }}
            >
              <Icons.watch size={IconSize.action} />
            </ActionIcon>
          </Tooltip>
        )}
      />
    </Card>
  );
}
