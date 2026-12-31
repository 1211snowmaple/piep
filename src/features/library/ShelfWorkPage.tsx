import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { WorkRecap } from "@/features/assist/RecapPanel";
import { WorkAssist } from "@/features/assist/WorkAssist";
import { AddToCollectionModal } from "@/features/collections/AddToCollectionModal";
import {
  Alert,
  Badge,
  Button,
  Card,
  Group,
  Image,
  Paper,
  Select,
  Stack,
  Text,
} from "@mantine/core";
import { modals } from "@mantine/modals";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { notifications } from "@mantine/notifications";
import { MotionTabs as Tabs } from "@/components/MotionTabs";
import { useAppNavigate, useAppRouter, useAppSearchParams } from "@/app/router";
import { ErrorState, LoadingState } from "@/components/AsyncState";
import { BoundedJsonView } from "@/components/BoundedJsonView";
import { RevisionDiff } from "@/components/RevisionDiff";
import { RevisionMetadataDiff } from "@/components/RevisionMetadataDiff";
import { PdfOriginalViewer, type PdfOriginalTarget } from "@/components/PdfOriginalViewer";
import { PageTrail } from "@/app/PageTrail";
import { Icons } from "@/lib/icons";
import { errorMessage, formatBytes, formatDate, formatFreshness, formatNumber } from "@/lib/format";
import { prepareDocumentHtml } from "@/lib/content";
import { useContentLinkNavigation, useLibraryLinkMarks } from "@/lib/contentLinks";
import { getIpc } from "@/services/ipc";
import {
  isShelfPdf,
  shelfContent,
  shelfEditHistory,
  shelfEditPointer,
  shelfMedia,
  shelfOriginal,
  shelfRevisionSnapshot,
  shelfSetUserState,
  shelfWork,
  shelfBodyUrl,
  shelfFileUrl,
  staleEditBaseOf,
  type ShelfEditChange,
  type ShelfEditorRevision,
  type ShelfMedia,
  type ShelfVersion,
} from "@/services/shelfApi";
import { invalidateShelf, shelfWorkCollections } from "@/features/library/shelf";
import { AssetCard, AssetGrid, ContentPagination, parseWorkTab } from "@/features/library/workPageParts";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { WorkHero } from "@/features/library/WorkHero";
import { NoticeButton, WorkNotice, WorkOverview } from "@/features/library/WorkOverview";
import { useWorkOrders, WorkRelated } from "@/features/library/WorkRelated";
import { EditStatusStrip } from "@/features/library/EditStatusStrip";
import type { WorkEditRevision } from "@/types/library";
import { runSingleCheck } from "@/features/updates/startSingleCheck";
import { listPendingRevisionsCommand, previewPendingRevisionCommand } from "@/services/updateJobApi";

type ContentLocation = { workId: string; snapshot: string | null; page: number; top: number };
const contentLocations = new WeakMap<object, Map<number, ContentLocation>>();

function locationsFor(client: object) {
  let locations = contentLocations.get(client);
  if (!locations) {
    locations = new Map();
    contentLocations.set(client, locations);
  }
  return locations;
}

/** 「画像 10枚・添付 1件」。無いほうは書かない。 */
function mediaSummary(media: ShelfMedia[]): string {
  const files = media.filter((item) => item.kind === "file").length;
  const images = media.length - files;
  return [images > 0 && `画像 ${formatNumber(images)}枚`, files > 0 && `添付 ${formatNumber(files)}件`].filter(Boolean).join("・") || "画像・添付";
}

function versionDate(version: ShelfVersion): string {
  return formatDate(new Date(version.saved_at).toISOString(), true);
}

function revisionDate(revision: ShelfEditorRevision): string {
  return formatDate(new Date(revision.createdAt).toISOString(), true);
}

/** 本文の上の知らせが読む形へ。 */
function stripRevision(revision: ShelfEditorRevision, status: string): WorkEditRevision {
  const at = new Date(revision.createdAt).toISOString();
  return { id: 0, workId: 0, baseVersion: revision.baseVersion, status, title: revision.title, contentHash: null, createdAt: at, updatedAt: at };
}

/**
 * 棚の作品の画面。お気に入り・更新監視・コレクションと編集（編集画面へ進む・取り込んだ本文に
 * 戻す・以前の編集版をもう一度反映する・一覧から外す）を書く。
 *
 * 並びは頭・概要・本文・画像と添付・履歴・保存データ。本文は棚の「本文の中の指定 → 画像」の
 * 対応で画像を引き、ファイル名には頼らない。
 */
export function ShelfWorkPage({ workId }: { workId: string }) {
  const navigate = useAppNavigate();
  const openContentLink = useContentLinkNavigation();
  const readOnly = getIpc().isPreview;
  const queryClient = useQueryClient();
  const { historyIndex, navigationType } = useAppRouter();
  const locations = locationsFor(queryClient);
  const remembered = navigationType === "pop" ? locations.get(historyIndex) : undefined;
  const initialLocation = remembered?.workId === workId ? remembered : undefined;
  const [searchParams, setSearchParams] = useAppSearchParams();
  const tab = parseWorkTab(searchParams.get("tab"));
  const setTab = (next: string | null) => {
    const params = new URLSearchParams(searchParams);
    const normalized = parseWorkTab(next);
    if (normalized === "overview") params.delete("tab"); else params.set("tab", normalized);
    setSearchParams(params, { replace: true });
  };
  const [contentPage, setContentPage] = useState(initialLocation?.page ?? 1);
  // 履歴から「この版の本文を見る」で選んだ版。null は今読む本文。
  const [contentSnapshot, setContentSnapshot] = useState<string | null>(initialLocation?.snapshot ?? null);
  const [assetSnapshot, setAssetSnapshot] = useState<string | null>(null);
  const [selectedSnapshot, setSelectedSnapshot] = useState<string | null>(null);
  const [originalSnapshot, setOriginalSnapshot] = useState<string | null>(null);
  const [visibleAssetCount, setVisibleAssetCount] = useState(80);
  const [pdfOriginal, setPdfOriginal] = useState<PdfOriginalTarget | null>(null);
  const contentFrameRef = useRef<HTMLDivElement>(null);
  const contentBodyRef = useRef<HTMLDivElement>(null);

  const workQuery = useQuery({
    queryKey: ["shelf-work", workId],
    queryFn: () => shelfWork(workId),
  });
  const work = workQuery.data;
  const orders = useWorkOrders(workId);
  // コレクションに入れる・関連作品からひな型を作る。
  const [collectionOpened, setCollectionOpened] = useState(false);
  const workCollectionsQuery = useQuery({
    queryKey: ["shelf-work-collections", workId],
    queryFn: () => shelfWorkCollections(workId),
  });
  const collectionCount = workCollectionsQuery.data?.length ?? 0;
  const [checking, setChecking] = useState(false);
  const [watchingChange, setWatchingChange] = useState<boolean | null>(null);
  const changeWatching = async (watching: boolean) => {
    if (watchingChange !== null) return;
    setWatchingChange(watching);
    try {
      await shelfSetUserState(workId, { watching });
      await invalidateShelf(queryClient);
    } catch (error) {
      notifications.show({ color: "red", title: "更新監視を変更できません", message: errorMessage(error) });
    } finally { setWatchingChange(null); }
  };
  const checkWork = async () => {
    if (checking || !work) return;
    setChecking(true);
    try {
      await runSingleCheck({ kind: "work", workId, label: work.title }, () => navigate("/updates"));
    } finally { setChecking(false); }
  };
  // 下書き・反映中の版・以前の編集版。
  const historyQuery = useQuery({
    queryKey: ["shelf-edit-history", workId],
    queryFn: () => shelfEditHistory(workId),
  });
  const editHistory = historyQuery.data;
  const archived = editHistory?.archived ?? [];
  // 編集の指し先を変える（版そのものは残る）。今の世代は押したときに引き直す。
  const [changing, setChanging] = useState<string | null>(null);
  const changeEdit = async (key: string, change: ShelfEditChange, done: string, failed: string) => {
    setChanging(key);
    try {
      const { generation } = await shelfEditHistory(workId);
      await shelfEditPointer(workId, generation, change);
      await invalidateShelf(queryClient);
      notifications.show({ color: "green", message: done });
    } catch (error) {
      notifications.show({ color: "red", title: failed, message: errorMessage(error) });
    } finally {
      setChanging(null);
    }
  };
  const revertEdit = () => changeEdit("revert", { kind: "unpublish" }, "取り込んだ本文に戻しました", "本文を戻せません");
  const confirmRestore = (revision: ShelfEditorRevision) => modals.openConfirmModal({
    title: "この編集版をもう一度反映しますか？",
    children: <Text size="sm">読書画面とEPUBは、{revisionDate(revision)}の編集版を使うようになります。{editHistory?.active ? "いま反映している編集版は、ここに残ります。" : ""}</Text>,
    labels: { confirm: "反映する", cancel: "やめる" },
    onConfirm: () => { void changeEdit(`restore-${revision.id}`, { kind: "restore", edit: revision.id }, "編集版を反映しました", "編集版を反映できません"); },
  });
  // 一覧から外す。封をした版は棚に残るが、ここからはもう反映できない。
  const confirmForget = (revision: ShelfEditorRevision | null) => modals.openConfirmModal({
    title: revision ? "この編集版を一覧から外しますか？" : `以前の編集版を${formatNumber(archived.length)}件すべて一覧から外しますか？`,
    children: <Text size="sm">{revision ? `${revisionDate(revision)}の編集版を一覧から外します。` : ""}外した編集版は、ここからはもう反映できません。取り込んだ本文と、いま反映している編集版・下書きは残ります。</Text>,
    labels: { confirm: "外す", cancel: "やめる" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => {
      void (revision
        ? changeEdit(`forget-${revision.id}`, { kind: "forget", edit: revision.id }, "編集版を一覧から外しました", "編集版を外せません")
        : changeEdit("forget-all", { kind: "forget_all" }, "以前の編集版を一覧から外しました", "編集版を外せません"));
    },
  });
  const toggleFavorite = async () => {
    if (!work) return;
    try {
      await shelfSetUserState(workId, { favorite: !work.favorite });
      await invalidateShelf(queryClient);
    } catch (error) {
      notifications.show({ color: "red", title: "お気に入りを変更できません", message: errorMessage(error) });
    }
  };
  const versions = useMemo(() => [...(work?.versions ?? [])].sort((left, right) => right.version - left.version), [work?.versions]);
  const contentQuery = useQuery({
    queryKey: ["shelf-content", workId, contentSnapshot, contentPage - 1],
    queryFn: () => shelfContent(workId, contentSnapshot, contentPage - 1),
    enabled: tab === "content",
    placeholderData: (previous) => previous,
  });
  const mediaQuery = useQuery({
    queryKey: ["shelf-media", workId, assetSnapshot],
    queryFn: () => shelfMedia(workId, assetSnapshot),
    enabled: tab === "assets",
  });
  const originalQuery = useQuery({
    queryKey: ["shelf-original", workId, originalSnapshot],
    queryFn: () => shelfOriginal(workId, originalSnapshot),
    enabled: tab === "json",
  });
  // 取り込んでいない改稿は作品の属性ではなく、更新確認が見つけた事実なので
  // 作品の行には入っていない。画面側で一度だけ引いて突き合わせる。
  const pendingRevisions = useQuery({
    queryKey: ["pending-revisions"],
    queryFn: listPendingRevisionsCommand,
    // 無効化は更新確認の側から届く（invalidateAfterUpdateJob）。
    staleTime: 30_000,
  });
  const pendingRevision = pendingRevisions.data?.find((entry) => entry.work === workId);
  // 未保存の改稿があれば、まずそれと保存済みの現在の版を比べる。版を選べばそちらへ移る。
  const [pendingChosen, setPendingChosen] = useState<boolean | null>(null);
  const showPending = Boolean(pendingRevision) && (pendingChosen ?? true);
  const pendingPreview = useQuery({
    queryKey: ["pending-revision-preview", workId],
    queryFn: () => previewPendingRevisionCommand(workId),
    enabled: tab === "history" && showPending,
    staleTime: 0,
  });
  const chooseVersion = (snapshot: string) => {
    setSelectedSnapshot(snapshot);
    setPendingChosen(false);
  };
  // 履歴は、選んだ版と一つ前の版を比べる。何も選んでいなければ現在の版。
  // 未保存の改稿を比べるときは、保存済みの現在の版を手前に置く。
  const selected = showPending
    ? versions.find((version) => version.snapshot === work?.snapshot_id) ?? versions[0] ?? null
    : versions.find((version) => version.snapshot === selectedSnapshot) ?? versions[0] ?? null;
  const previous = selected && !showPending ? versions.find((version) => version.version < selected.version) ?? null : null;
  const selectedText = useQuery({
    queryKey: ["shelf-revision-snapshot", workId, selected?.snapshot],
    queryFn: () => shelfRevisionSnapshot(workId, selected!.snapshot),
    enabled: tab === "history" && Boolean(selected),
  });
  const previousText = useQuery({
    queryKey: ["shelf-revision-snapshot", workId, previous?.snapshot],
    queryFn: () => shelfRevisionSnapshot(workId, previous!.snapshot),
    enabled: tab === "history" && Boolean(previous),
  });

  const contentReady = !contentQuery.isPlaceholderData && contentQuery.data?.page === contentPage - 1;
  const preparedHtml = useMemo(
    () => tab === "content" && contentReady ? prepareDocumentHtml(contentQuery.data?.html ?? "", shelfBodyUrl) : "",
    [contentQuery.data?.html, contentReady, tab],
  );
  const preparedMarkup = useMemo(() => ({ __html: preparedHtml }), [preparedHtml]);
  const initializedHistory = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (initializedHistory.current === historyIndex) return;
    initializedHistory.current = historyIndex;
    if (!initialLocation) {
      locations.set(historyIndex, { workId, snapshot: null, page: 1, top: 0 });
      setContentSnapshot(null);
      setContentPage(1);
    } else {
      setContentSnapshot(initialLocation.snapshot);
      setContentPage(initialLocation.page);
    }
  }, [historyIndex, initialLocation, locations, workId]);
  useLayoutEffect(() => {
    if (tab !== "content" || !contentReady || !contentFrameRef.current) return;
    const saved = locations.get(historyIndex);
    if (saved?.workId === workId && saved.snapshot === contentSnapshot && saved.page === contentPage) {
      contentFrameRef.current.scrollTop = saved.top;
    }
  }, [contentPage, contentReady, contentSnapshot, historyIndex, locations, preparedHtml, tab, workId]);
  useLibraryLinkMarks(contentBodyRef, preparedHtml);
  const captionHtml = useMemo(() => prepareDocumentHtml(work?.caption ?? "", shelfBodyUrl, { inlineLinks: true }), [work?.caption]);

  const goToContentPage = (page: number, snapshot = contentSnapshot) => {
    locations.set(historyIndex, { workId, snapshot, page, top: 0 });
    setContentPage(page);
    if (contentFrameRef.current) contentFrameRef.current.scrollTop = 0;
  };
  const showVersionContent = (snapshot: string | null) => {
    setContentSnapshot(snapshot);
    goToContentPage(1, snapshot);
    setTab("content");
  };
  const showVersionOriginal = (snapshot: string | null) => {
    setOriginalSnapshot(snapshot);
    setTab("json");
  };
  const versionActions = selected ? <Group gap="xs">
    <Button size="xs" variant="light" disabled={selectedText.data?.text == null} onClick={() => showVersionContent(selected.snapshot === current?.snapshot && !edited ? null : selected.snapshot)}>この版の本文を見る</Button>
    <Button size="xs" variant="default" onClick={() => showVersionOriginal(selected.snapshot)}>この版の保存データを見る</Button>
  </Group> : undefined;
  const handleContentClick = (event: React.MouseEvent<HTMLElement>) => {
    // 取り込んだ本文の頭の「原本を見る」。印はファイルの識別子を持つ。
    const original = (event.target as HTMLElement).closest<HTMLElement>("button.attachment-original");
    if (original) {
      event.preventDefault();
      const file = original.dataset.localPath;
      if (file) setPdfOriginal({ workId, localPath: file, fileName: original.dataset.fileName || "添付ファイル" });
      return;
    }
    void openContentLink(event);
  };

  if (workQuery.isLoading) return <div className="page"><LoadingState label="作品を開いています" /></div>;
  if (workQuery.error || !work) return <div className="page"><ErrorState error={workQuery.error ?? "作品が見つかりません"} retry={() => workQuery.refetch()} /></div>;

  const edited = work.edit_id !== null;
  // 編集のあとに取り込んだ改稿は、編集版を読んでいるあいだ見えない。
  const staleBase = staleEditBaseOf(work);
  const current = versions.find((version) => version.snapshot === work.snapshot_id) ?? versions[0] ?? null;
  const media = mediaQuery.data ?? [];
  const visibleMedia = media.slice(0, visibleAssetCount);
  const previewImage = (item: ShelfMedia) => {
    const src = shelfFileUrl(item.file);
    if (!src) return;
    const name = item.name ?? item.role;
    modals.open({
      title: name,
      size: "min(92vw, 1100px)",
      yOffset: 24,
      radius: "lg",
      closeButtonProps: { "aria-label": "閉じる" },
      classNames: { content: "asset-preview-modal" },
      children: <div className="asset-preview"><div className="asset-preview__canvas"><Image src={src} alt={name} fit="contain" /></div><Group className="asset-preview__footer" justify="space-between"><Text size="sm" c="dimmed">{formatBytes(item.length)}{item.mime_type ? ` · ${item.mime_type.replace("image/", "").toUpperCase()}` : ""}</Text></Group></div>,
    });
  };

  return (
    <div className="page page--contained work-page">
      <PageTrail parent="ライブラリ" to="/library" current={work.title} />
      <WorkHero
        work={work}
        order={orders.data?.find((order) => order.kind === "series") ?? null}
        pendingRevision={Boolean(pendingRevision)}
        readOnly={readOnly}
        checking={checking}
        onCheck={() => { void checkWork(); }}
        onFavorite={() => { void toggleFavorite(); }}
        watching={watchingChange ?? work.watching}
        watchingBusy={watchingChange !== null}
        onWatching={(watching) => { void changeWatching(watching); }}
        collectionCount={collectionCount}
        onCollection={() => setCollectionOpened(true)}
      />
      <AddToCollectionModal
        key={workId}
        opened={collectionOpened}
        onClose={() => setCollectionOpened(false)}
        works={[{ source: work.provider, sourceId: work.external_key }]}
        startWithNew={false}
        includedCollectionIds={workCollectionsQuery.data?.map((collection) => collection.id)}
        onSuggest={() => {
          setCollectionOpened(false);
          navigate(`/library?tab=collections&suggest=${workId}`);
        }}
      />

      <Tabs value={tab} onChange={setTab} mt="md" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="overview">概要</Tabs.Tab>
          <Tabs.Tab value="content">本文</Tabs.Tab>
          <Tabs.Tab value="assets">画像・添付 <Badge size="xs" variant="light" ml={4}>{work.media_count}</Badge></Tabs.Tab>
          <Tabs.Tab value="history">履歴 <Badge size="xs" variant="light" ml={4}>{versions.length}</Badge></Tabs.Tab>
          <Tabs.Tab value="json">保存データ</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="overview" pt="md">
          <Stack gap="md">
            {pendingRevision && (
              <WorkNotice
                tone="warning"
                title="取得元に未保存の改稿があります"
                actions={<>
                  <NoticeButton onClick={() => { setPendingChosen(true); setTab("history"); }}>差分を見る</NoticeButton>
                  <NoticeButton onClick={() => navigate("/updates")}>新作・改稿の画面で保存</NoticeButton>
                </>}
              >
                {formatFreshness(pendingRevision.foundAt)}に検出{edited && "・保存しても編集版の表示は変わりません"}
              </WorkNotice>
            )}
            {edited && (
              <WorkNotice
                tone={staleBase === null ? "info" : "warning"}
                title={staleBase === null ? "編集版を表示しています" : `取り込み済みの v${work.version_number} は表示されていません`}
                actions={<NoticeButton icon={Icons.undo} loading={changing === "revert"} onClick={() => modals.openConfirmModal({ title: "取り込んだ本文に戻しますか？", children: <Text size="sm">リーダーとEPUBは取り込んだままの本文を使うようになります。編集した版は履歴に残ります。</Text>, labels: { confirm: "元に戻す", cancel: "キャンセル" }, onConfirm: () => { void revertEdit(); } })}>取り込んだ本文に戻す</NoticeButton>}
              >
                {work.editBaseVersion === null ? "取り込んだ本文も残っています" : `v${work.editBaseVersion} をもとに編集した本文です。取り込んだ本文も残っています`}
              </WorkNotice>
            )}
            {editHistory?.draft && (
              <WorkNotice
                tone="warning"
                title="反映していない下書きがあります"
                actions={<NoticeButton icon={Icons.edit} onClick={() => navigate(`/editor/${workId}`)}>編集画面で開く</NoticeButton>}
              >
                {revisionDate(editHistory.draft)}に保存・読書画面とEPUBにはまだ使われません
              </WorkNotice>
            )}
            {archived.length > 0 && (
              <WorkNotice title={`以前の編集版が${formatNumber(archived.length)}件あります`} actions={<NoticeButton icon={Icons.versionHistory} onClick={() => setTab("history")}>履歴を見る</NoticeButton>}>
                履歴からもう一度反映できます
              </WorkNotice>
            )}
            <WorkOverview work={work} version={current?.version ?? work.version_number} captionHtml={captionHtml} onLink={openContentLink} collections={workCollectionsQuery.data ?? []} />
            {/* モデルの手伝い。設定していなければ何も出ない。 */}
            <WorkAssist workId={workId} />
            <WorkRecap workId={workId} />
          </Stack>
          <WorkRelated work={work} readOnly={readOnly} />
        </Tabs.Panel>
        <Tabs.Panel value="content" pt="lg">
          {contentQuery.isLoading ? <LoadingState label="本文を読み込んでいます" /> : contentQuery.error ? <ErrorState error={contentQuery.error} retry={() => contentQuery.refetch()} /> : !contentReady ? <LoadingState label="本文を読み込んでいます" /> : <Stack gap="sm">
            {contentSnapshot !== null && <Group justify="space-between"><Text size="xs" c="dimmed">保存済み v{versions.find((version) => version.snapshot === contentSnapshot)?.version ?? "?"}</Text><Button variant="subtle" size="xs" onClick={() => showVersionContent(null)}>現在の本文へ</Button></Group>}
            {contentSnapshot === null && editHistory?.draft && <EditStatusStrip activeRevision={null} draftRevision={stripRevision(editHistory.draft, "draft")} onEdit={() => navigate(`/editor/${workId}`)} />}
            {contentSnapshot === null && edited && <Text size="xs" c="dimmed">{work.editBaseVersion === null ? "編集版の本文です。" : `v${work.editBaseVersion} をもとに編集した本文です。`}{staleBase !== null && `取り込み済みの v${work.version_number} は表示されていません。`}</Text>}
            {/* 取得元の応答に本文が無い作品（公開範囲の外の投稿など）。空の枠だけを出さない。 */}
            {contentQuery.data?.html.trim() ? <Paper className="content-frame" withBorder ref={contentFrameRef} onScroll={(event) => {
              locations.set(historyIndex, { workId, snapshot: contentSnapshot, page: contentPage, top: event.currentTarget.scrollTop });
            }}>
              <div ref={contentBodyRef} className="content-preview content-preview--paged" onClick={handleContentClick} dangerouslySetInnerHTML={preparedMarkup} />
            </Paper> : <Alert color="gray">この版には本文がありません。</Alert>}
            <ContentPagination current={contentPage} total={contentQuery.data?.pageCount ?? 1} onChange={goToContentPage} />
          </Stack>}
        </Tabs.Panel>
        <Tabs.Panel value="assets" pt="lg">
          <Group justify="space-between" mb="md" wrap="nowrap"><Text fw={700}>{mediaQuery.data ? mediaSummary(media) : "画像・添付"}{media.length > 0 && <Text component="span" size="sm" c="dimmed" ml={10}>{formatBytes(media.reduce((sum, item) => sum + item.length, 0))}</Text>}</Text><Select size="xs" w={160} aria-label="画像・添付の保存版" value={assetSnapshot ?? "current"} onChange={(value) => { setAssetSnapshot(value && value !== "current" ? value : null); setVisibleAssetCount(80); }} allowDeselect={false} data={[{ value: "current", label: `現在（v${current?.version ?? work.version_number}）` }, ...versions.filter((version) => version.snapshot !== current?.snapshot).map((version) => ({ value: version.snapshot, label: `保存済み v${version.version}` }))]} /></Group>
          {mediaQuery.isLoading ? <LoadingState label="画像・添付を読み込んでいます" /> : mediaQuery.error ? <ErrorState error={mediaQuery.error} retry={() => mediaQuery.refetch()} /> : <AssetGrid total={media.length} shown={visibleMedia.length} onShowMore={() => setVisibleAssetCount((count) => Math.min(media.length, count + 80))}>{visibleMedia.map((item, index) => {
            const src = item.kind === "media" ? shelfFileUrl(item.file) : null;
            const name = item.name ?? item.role;
            // PDF は外のアプリへ渡さない方針なので、アプリの中で紙面を見せる。
            const pdf = isShelfPdf(item) ? item.file : null;
            const open = src ? () => previewImage(item) : pdf ? () => setPdfOriginal({ workId, localPath: pdf, fileName: name }) : undefined;
            return <AssetCard key={`${item.kind}-${index}`} name={name} src={src} bytes={item.length} type={item.mime_type || item.kind} onOpen={open} badges={<>
              {pdf && <Badge className="asset-card__badge" size="xs" color="gray" variant="filled">原本を見る</Badge>}
              {!item.file && <Badge className="asset-card__badge" size="xs" color="gray" variant="filled">未保存</Badge>}
            </>} />;
          })}</AssetGrid>}
        </Tabs.Panel>
        <Tabs.Panel value="history" pt="lg">
          {edited && <Alert color="piep" mb="md">編集しても取得元の版は増えません。編集版は{work.editBaseVersion === null ? "取得元の版" : ` v${work.editBaseVersion} `}の上に重ねて保存してあり、いま読む本文に使います。</Alert>}
          <div className="history-layout">
            <nav className="history-layout__versions" aria-label="保存した版">
              {pendingRevision && <Paper component="button" type="button" p="xs" withBorder className="version-row" data-source-newer data-active={showPending || undefined} onClick={() => setPendingChosen(true)} title={`保存済み v${current?.version ?? "?"} と比較できます。開くだけでは保存されません`}>
                <Group justify="space-between" wrap="nowrap" gap={6}><Text size="sm" fw={700}>取得元の改稿</Text><Badge size="xs" color="yellow">未保存</Badge></Group>
                <Text size="xs" c="dimmed">{formatFreshness(pendingRevision.foundAt)}に検出</Text>
              </Paper>}
              {editHistory?.active && <Paper p="xs" withBorder className="version-row version-row--static">
                <Group justify="space-between" wrap="nowrap" gap={6}><Text size="sm" fw={700}>編集版</Text><Badge size="xs" color="piep">現在</Badge></Group>
                <Text size="xs" c="dimmed">v{editHistory.active.baseVersion} をもとに</Text>
                <Text size="xs" c="dimmed">{revisionDate(editHistory.active)}</Text>
              </Paper>}
              {editHistory?.draft && <Paper p="xs" withBorder className="version-row version-row--static">
                <Group justify="space-between" wrap="nowrap" gap={6}><Text size="sm" fw={700}>下書き</Text><Badge size="xs" color="yellow" variant="light">未反映</Badge></Group>
                <Text size="xs" c="dimmed">{revisionDate(editHistory.draft)}</Text>
                <Button mt={6} size="compact-xs" variant="default" fullWidth onClick={() => navigate(`/editor/${workId}`)}>編集画面で開く</Button>
              </Paper>}
              {archived.length >= 2 && <Group justify="space-between" wrap="nowrap" gap={6} px={4}>
                <Text size="xs" c="dimmed">以前の編集版 {formatNumber(archived.length)}件</Text>
                <DangerButton size="compact-xs" loading={changing === "forget-all"} onClick={() => confirmForget(null)}>すべて外す</DangerButton>
              </Group>}
              {archived.map((revision) => <Paper key={`edit-${revision.id}`} p="xs" withBorder className="version-row version-row--static">
                <Group justify="space-between" wrap="nowrap" gap={6}><Text size="sm" fw={700}>以前の編集版</Text><Badge size="xs" color="gray" variant="light">未使用</Badge></Group>
                <Text size="xs" c="dimmed">v{revision.baseVersion} をもとに</Text>
                <Text size="xs" c="dimmed">{revisionDate(revision)}</Text>
                <Button mt={6} size="compact-xs" variant="default" fullWidth loading={changing === `restore-${revision.id}`} onClick={() => confirmRestore(revision)}>もう一度反映</Button>
                <DangerButton mt={4} size="compact-xs" fullWidth loading={changing === `forget-${revision.id}`} onClick={() => confirmForget(revision)}>一覧から外す</DangerButton>
              </Paper>)}
              {versions.map((version) => <Paper component="button" type="button" key={version.snapshot} p="xs" withBorder className="version-row" data-active={(!showPending && selected?.snapshot === version.snapshot) || undefined} onClick={() => chooseVersion(version.snapshot)}>
                <Group justify="space-between" wrap="nowrap" gap={6}><Text size="sm" fw={700}>v{version.version}</Text>{version.snapshot === current?.snapshot && <Badge size="xs">{edited ? "取得元の最新版" : "現在"}</Badge>}</Group>
                <Text size="xs" c="dimmed">{versionDate(version)}</Text>
                {version.text_length !== null && <Text size="xs" c="dimmed">{formatNumber(version.text_length)}字</Text>}
              </Paper>)}
            </nav>
            <Card p="lg" className="version-preview">
              {!selected
                ? <Alert color="gray">保存した版がありません。</Alert>
                : showPending
                  ? selectedText.isLoading || pendingPreview.isLoading
                    ? <LoadingState label="変更内容を読み込んでいます" />
                    : selectedText.error || pendingPreview.error
                      ? <ErrorState error={selectedText.error ?? pendingPreview.error} retry={() => { selectedText.refetch(); pendingPreview.refetch(); }} />
                      : <RevisionDiff
                        beforeVersion={selected.version}
                        afterVersion={selected.version + 1}
                        beforeLabel={`保存済み v${selected.version}`}
                        afterLabel="取得元の改稿（未保存）"
                        beforeText={selectedText.data?.text ?? ""}
                        beforeMetadata={selectedText.data?.metadata}
                        afterMetadata={pendingPreview.data?.metadata}
                        afterText={pendingPreview.data?.text ?? ""}
                        actions={<Button size="xs" variant="default" onClick={() => navigate("/updates")}>新作・改稿の画面で保存</Button>}
                      />
                : selectedText.isLoading || (previous && previousText.isLoading)
                  ? <LoadingState label="変更内容を読み込んでいます" />
                  : selectedText.error || previousText.error
                    ? <ErrorState error={selectedText.error ?? previousText.error} retry={() => { selectedText.refetch(); previousText.refetch(); }} />
                    : selectedText.data?.text === null || (previous && previousText.data?.text === null)
                      ? <Stack gap="md"><Alert color="gray">一方の版に本文が保存されていないため、本文の差分は比較できません。</Alert>{previousText.data?.metadata && selectedText.data?.metadata && <RevisionMetadataDiff before={previousText.data.metadata} after={selectedText.data.metadata} />}{versionActions}</Stack>
                      : <RevisionDiff
                        beforeVersion={previous?.version ?? null}
                        afterVersion={selected.version}
                        beforeText={previous ? previousText.data?.text ?? null : null}
                        afterText={selectedText.data?.text ?? ""}
                        beforeMetadata={previous ? previousText.data?.metadata : undefined}
                        afterMetadata={selectedText.data?.metadata}
                        actions={versionActions}
                      />}
            </Card>
          </div>
        </Tabs.Panel>
        <Tabs.Panel value="json" pt="lg"><Stack gap="sm">
          {originalSnapshot !== null && <Group justify="space-between"><Text size="xs" c="dimmed">保存済み v{versions.find((version) => version.snapshot === originalSnapshot)?.version ?? "?"} の保存データ</Text><Button size="xs" variant="subtle" onClick={() => showVersionOriginal(null)}>現在の保存データへ</Button></Group>}
          {originalQuery.isLoading ? <LoadingState /> : originalQuery.error ? <ErrorState error={originalQuery.error} retry={() => originalQuery.refetch()} /> : originalQuery.data ? <BoundedJsonView jsonText={originalQuery.data} description={originalSnapshot === null ? "現在の版を作ったときに取得元から受け取ったデータを表示します（JSON形式）" : "選んだ版の取得元のデータを表示します（JSON形式）"} /> : <Alert color="gray">この版には取得元から受け取ったデータが残っていません。</Alert>}
        </Stack></Tabs.Panel>
      </Tabs>
      <PdfOriginalViewer target={pdfOriginal} onClose={() => setPdfOriginal(null)} />
    </div>
  );
}
