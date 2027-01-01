import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { ActionIcon, Box, Button, Group, SegmentedControl, Slider, Stack, Text, TextInput, Tooltip, UnstyledButton } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { READER_FONTS, READER_TYPE_LIMITS, type ReaderFont } from "@shared/readerType";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { WorkCard } from "@/components/WorkCard";
import { shelfEntry } from "@/features/library/shelf";
import { WorkInfo } from "@/features/library/WorkOverview";
import type { Bookmark } from "@shared/bookmarks";
import { highlightMatches } from "@shared/readerSearch";
import { defaults, type ReaderSettings } from "@/features/reader/readerSettings";
import { formatNumber, dayTime } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { shelfWork } from "@/services/shelfApi";
import type { ReaderOutlineEntry, ReaderSearchHit } from "@/types/library";

/**
 * 読む画面の右の面。目次・しおり・検索・設定などは、いつも同じ場所に一つだけ開く。
 *
 * 上下の帯は覆わない。広い窓では本文の隣に並び、開いたまま読み進められる。
 */
export function ReaderPanel({ title, top, foot, wide, onClose, children }: { title: string; top?: ReactNode; foot?: ReactNode; wide?: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const panel = ref.current;
    if (panel && !panel.contains(before)) (panel.querySelector<HTMLElement>("[data-panel-focus]") ?? panel).focus({ preventScroll: true });
    // 閉じたら、開く前に使っていた所へ焦点を返す。
    return () => { if (before?.isConnected && (panel?.contains(document.activeElement) || document.activeElement === document.body)) before.focus({ preventScroll: true }); };
  }, []);
  return (
    <aside
      ref={ref}
      className="reader-panel"
      data-wide={wide || undefined}
      role="dialog"
      aria-label={title}
      tabIndex={-1}
      onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); onClose(); } }}
    >
      <div className="reader-panel__head">
        <Text component="h2" fw={700}>{title}</Text>
        <Tooltip label="閉じる"><ActionIcon variant="subtle" color="gray" size={32} aria-label="閉じる" onClick={onClose}><Icons.cancel size={IconSize.nav} /></ActionIcon></Tooltip>
      </div>
      {top && <div className="reader-panel__top">{top}</div>}
      <div className="reader-panel__body piep-scroll-y">{children}</div>
      {foot && <div className="reader-panel__foot">{foot}</div>}
    </aside>
  );
}

export function OutlinePanel({ entries, page, paged, onOpen, onClose }: { entries: ReaderOutlineEntry[]; page: number; paged: boolean; onOpen: (entry: ReaderOutlineEntry) => void; onClose: () => void }) {
  return (
    <ReaderPanel title="目次" onClose={onClose}>
      <div className="reader-list">
        {entries.map((entry) => (
          <UnstyledButton key={`${entry.page}-${entry.index}-${entry.title}`} className="reader-list__row" data-active={(paged && entry.page === page) || undefined} onClick={() => onOpen(entry)}>
            <span className="reader-list__title">{entry.title}</span>
            {paged && <span className="reader-list__note">{entry.page}ページ</span>}
          </UnstyledButton>
        ))}
      </div>
    </ReaderPanel>
  );
}

export function BookmarksPanel({ bookmarks, addDisabled, onAdd, onOpen, onRemove, onClose }: { bookmarks: Bookmark[]; addDisabled: boolean; onAdd: () => void; onOpen: (bookmark: Bookmark) => void; onRemove: (id: string) => void; onClose: () => void }) {
  return (
    <ReaderPanel title="しおり" onClose={onClose} top={<Button fullWidth variant="default" size="xs" leftSection={<Icons.saveSearch size={IconSize.menu} />} disabled={addDisabled} onClick={onAdd}>ここに挟む</Button>}>
      {bookmarks.length ? (
        <div className="reader-list">
          {bookmarks.map((bookmark) => (
            <div key={bookmark.id} className="reader-list__item">
              {/* 番号と割合だけでは、どれがどれだか分からなかった。書き出しを先に出す。 */}
              <UnstyledButton className="reader-list__row" data-stack aria-label={bookmark.label} onClick={() => onOpen(bookmark)}>
                {bookmark.excerpt && <span className="reader-list__title">{bookmark.excerpt}</span>}
                <span className="reader-list__note">{bookmark.label}・{dayTime(bookmark.createdAt)}</span>
              </UnstyledButton>
              <Tooltip label="しおりを削除"><ActionIcon variant="subtle" color="red" size={30} aria-label={`${bookmark.label}のしおりを削除`} onClick={() => onRemove(bookmark.id)}><Icons.delete size={IconSize.menu} /></ActionIcon></Tooltip>
            </div>
          ))}
        </div>
      ) : <EmptyState icon={Icons.savedSearch} title="しおりはまだありません" description="読んでいる所に挟むと、ここから戻れます。" />}
    </ReaderPanel>
  );
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

function Snippet({ text, term }: { text: string; term: string }) {
  const html = useMemo(() => highlightMatches(escapeHtml(text), term).html, [term, text]);
  return <span className="reader-list__title" dangerouslySetInnerHTML={{ __html: html }} />;
}

/** 一致の前後へ移る組。検索の面と、面を閉じたあとの小さな帯で同じ物を使う。 */
export function HitSteps({ label, canPrevious, canNext, onStep }: { label: string; canPrevious: boolean; canNext: boolean; onStep: (delta: 1 | -1) => void }) {
  return (
    <Group gap={4} wrap="nowrap">
      <Text size="xs" c="dimmed" className="reader-hit-count">{label}</Text>
      <Tooltip label="前の一致へ"><ActionIcon variant="subtle" color="gray" size={30} aria-label="前の一致へ" disabled={!canPrevious} onClick={() => onStep(-1)}><Icons.up size={IconSize.menu} /></ActionIcon></Tooltip>
      <Tooltip label="次の一致へ"><ActionIcon variant="subtle" color="gray" size={30} aria-label="次の一致へ" disabled={!canNext} onClick={() => onStep(1)}><Icons.down size={IconSize.menu} /></ActionIcon></Tooltip>
    </Group>
  );
}

export function FindPanel({ value, onChange, term, hits, loading, error, onRetry, paged, page, steps, onNext, onPrevious, onOpen, onClose }: {
  value: string;
  onChange: (value: string) => void;
  /** 実際に探した語。打っている途中の語とは、少しの間ずれる。 */
  term: string;
  hits: ReaderSearchHit[] | undefined;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  paged: boolean;
  page: number;
  /** 本文に印を入れてあるあいだの、前後の移動。 */
  steps: ReactNode;
  /** Enter で移る次の一致。最後の一致では無く、先頭に戻る。 */
  onNext?: () => void;
  /** Shift+Enter で戻る前の一致。 */
  onPrevious?: () => void;
  onOpen: (hit: ReaderSearchHit) => void;
  onClose: () => void;
}) {
  const total = hits?.reduce((sum, hit) => sum + hit.count, 0) ?? 0;
  const searching = value.trim().length > 0;
  return (
    <ReaderPanel title="本文内を検索" onClose={onClose} top={<>
      <TextInput
        data-panel-focus
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing && hits?.length) { if (steps && event.shiftKey) onPrevious?.(); else if (steps && onNext) onNext(); else onOpen(hits[0]); } }}
        leftSection={<Icons.search size={IconSize.action} />}
        rightSection={value && <ActionIcon variant="subtle" color="gray" size={26} aria-label="検索語を消す" onClick={() => onChange("")}><Icons.cancel size={IconSize.menu} /></ActionIcon>}
        placeholder="検索語を入力"
        aria-label="本文内の検索語"
      />
      <div className="reader-panel__status">{steps ?? <Text size="xs" c="dimmed">{searching && hits ? `${formatNumber(total)}件` : ""}</Text>}</div>
    </>}>
      {!searching
        ? <Text size="sm" c="dimmed">作品の全体から探します。かな・カナ、全角・半角の違いは区別しません。</Text>
        : loading ? <LoadingState label="本文を検索しています" />
          : error ? <ErrorState error={error} retry={onRetry} />
            : hits?.length
              ? <div className="reader-list">{hits.map((hit) => (
                <UnstyledButton key={`${hit.page}-${hit.snippet}`} className="reader-list__row" data-stack data-active={(paged && steps && hit.page === page) || undefined} onClick={() => onOpen(hit)}>
                  <Snippet text={hit.snippet} term={term.trim()} />
                  <span className="reader-list__note">{paged ? `${hit.page}ページ・` : ""}{formatNumber(hit.count)}件</span>
                </UnstyledButton>
              ))}</div>
              : hits && <EmptyState icon={Icons.search} title={`「${term.trim()}」は見つかりません`} description="かな・カナ、全角・半角の違いは区別しません。" />}
    </ReaderPanel>
  );
}

const THEMES: { value: ReaderSettings["theme"]; label: string }[] = [
  { value: "white", label: "白" },
  { value: "paper", label: "紙の色" },
  { value: "night", label: "ナイト" },
];

export function SettingsPanel({ settings, onChange, onClose }: { settings: ReaderSettings; onChange: (settings: ReaderSettings) => void; onClose: () => void }) {
  const slider = (label: string, value: number, shown: string, limits: { min: number; max: number; step: number }, change: (value: number) => void, marks?: { value: number; label: string }[]) => (
    <Box><Group justify="space-between" mb="sm"><Text size="sm" fw={700}>{label}</Text><Text size="xs" c="dimmed">{shown}</Text></Group><Slider aria-label={label} {...limits} value={value} onChange={change} marks={marks} /></Box>
  );
  return (
    <ReaderPanel title="表示設定" onClose={onClose} foot={<Button fullWidth size="xs" variant="default" leftSection={<Icons.undo size={IconSize.menu} />} onClick={() => onChange(defaults)}>初期設定に戻す</Button>}>
      <Stack gap="xl">
        {slider("文字サイズ", settings.fontSize, `${settings.fontSize}px`, READER_TYPE_LIMITS.fontSize, (fontSize) => onChange({ ...settings, fontSize }), [{ value: READER_TYPE_LIMITS.fontSize.min, label: "小" }, { value: defaults.fontSize, label: "標準" }, { value: READER_TYPE_LIMITS.fontSize.max, label: "大" }])}
        {slider("行間", settings.lineHeight, settings.lineHeight.toFixed(2), READER_TYPE_LIMITS.lineHeight, (lineHeight) => onChange({ ...settings, lineHeight }))}
        {slider("本文幅", settings.maxWidth, `${settings.maxWidth}px`, READER_TYPE_LIMITS.width, (maxWidth) => onChange({ ...settings, maxWidth }))}
        <Box><Text size="sm" fw={700} mb="sm">書体</Text><SegmentedControl aria-label="書体" fullWidth value={settings.font} onChange={(font) => onChange({ ...settings, font: font as ReaderFont })} data={(Object.keys(READER_FONTS) as ReaderFont[]).map((value) => ({ value, label: READER_FONTS[value].label }))} /><Text size="xs" c="dimmed" mt={6}>UD は字の形を見分けやすくした書体です。</Text></Box>
        <Box><Text size="sm" fw={700} mb="sm">文字の向き</Text><SegmentedControl aria-label="文字の向き" fullWidth value={settings.writing} onChange={(writing) => onChange({ ...settings, writing: writing as ReaderSettings["writing"] })} data={[{ value: "horizontal", label: "横書き" }, { value: "vertical", label: "縦書き" }]} /><Text size="xs" c="dimmed" mt={6}>縦書きは右から左へ進みます。矢印キーの向きも入れ替わります。</Text></Box>
        <Box>
          <Text size="sm" fw={700} mb="sm">背景</Text>
          <div className="reader-swatches" role="radiogroup" aria-label="背景">
            {THEMES.map((theme) => (
              <UnstyledButton key={theme.value} role="radio" aria-checked={settings.theme === theme.value} className={`reader-swatch reader-theme--${theme.value}`} onClick={() => onChange({ ...settings, theme: theme.value })}>{theme.label}</UnstyledButton>
            ))}
          </div>
        </Box>
      </Stack>
    </ReaderPanel>
  );
}

/** 作品の画面へ移らずに、公開日や最後の確認を見る。 */
export function InfoPanel({ workId, onOpenWork, onClose }: { workId: string; onOpenWork: () => void; onClose: () => void }) {
  const query = useQuery({ queryKey: ["shelf-work", workId], queryFn: () => shelfWork(workId) });
  return (
    <ReaderPanel title="作品情報" wide onClose={onClose} foot={<Button fullWidth size="xs" variant="default" onClick={onOpenWork}>作品の詳細を開く</Button>}>
      {query.data
        ? <Stack gap="md"><WorkCard work={shelfEntry(query.data)} /><WorkInfo work={query.data} /></Stack>
        : query.error ? <ErrorState error={query.error} retry={() => query.refetch()} /> : <LoadingState />}
    </ReaderPanel>
  );
}
