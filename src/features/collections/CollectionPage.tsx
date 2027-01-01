import { useEffect, useMemo, useState } from "react";
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Group,
  Menu,
  Paper,
  SegmentedControl,
  Stack,
  Text,
  Tooltip,
} from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { modals } from "@mantine/modals";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAppNavigate, useAppSearchParams, useRouteParams } from "@/app/router";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { ListPager, PagingModeToggle, useBoundedNumberedPage, usePageSize, usePagingMode } from "@/components/ListPager";
import { CollectionCover } from "@/components/CollectionCover";
import { NamedWorkList } from "@/components/NamedWorkList";
import { errorMessage, formatDate, formatNumber } from "@/lib/format";
import { ExpandableText } from "@/components/ExpandableText";
import { GroupContinue } from "@/features/library/GroupContinue";
import { SelectionBar } from "@/features/library/workSelection";
import { PageTrail } from "@/app/PageTrail";
import { Icons, IconSize } from "@/lib/icons";
import { parseViewMode, useViewMode } from "@/lib/viewMode";
import { CollectionSplitAssist } from "@/features/assist/CollectionSplitAssist";
import { AssistLauncher } from "@/features/assist/AssistLauncher";
import { useAssist } from "@/features/assist/useAssist";
import { usePageAssist } from "@/app/PageAssistContext";
import { isTauriRuntime } from "@/services/dbApi";
import { openSingleDialog } from "@/services/dialogApi";
import { exportCollectionEpub } from "@/services/epubApi";
import { readExportSettings, toCompressOptions } from "@/features/epub/exportSettings";
import type { CollectionAdditionCandidate, WorkCollection, WorkCollectionInput, WorkCollectionMember, WorkKey } from "@/types/collections";
import type { ShelfEntry } from "@/types/library";
import { CollectionAddWorksModal } from "./CollectionAddWorksModal";
import { CollectionAdditionsModal } from "./CollectionAdditionsModal";
import { CollectionCoverModal } from "./CollectionCoverModal";
import { CollectionRenameModal } from "./CollectionRenameModal";
import { collectionMemberKey, CollectionMemberList } from "./CollectionMemberList";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { shelfImportEditImage, type ShelfCollectionChange } from "@/services/shelfApi";
import {
  editShelfCollection,
  invalidateShelf,
  shelfCollection,
} from "@/features/library/shelf";

function workKey(work: { source: string; sourceId: string }): WorkKey {
  return { source: work.source, sourceId: work.sourceId };
}

export function optimisticCollectionOrder(
  collection: WorkCollection,
  members: WorkCollectionMember[],
): WorkCollection {
  return {
    ...collection,
    members: members.map((member, position) => ({ ...member, position })),
    coverTiles: members.slice(0, 4).map((member) => ({
      source: member.source,
      sourceId: member.sourceId,
      title: member.title,
      authorName: member.authorName,
      coverPath: member.coverPath,
    })),
  };
}

/** コレクション一つの詳細画面。一覧はライブラリの「作者」「シリーズ」と並べて置くので、
 *  番号の無い `/collections` はそこへ送り、二つ目の一覧は出さない。 */
export default function CollectionPage() {
  const { collectionId } = useRouteParams("/collections/:collectionId?");
  const runtime = isTauriRuntime();
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const [formOpened, form] = useDisclosure(false);
  const [renameAssist, setRenameAssist] = useState(false);
  const queryKey = ["shelf-collection", collectionId];
  const collectionQuery = useQuery({
    queryKey,
    queryFn: () => shelfCollection(collectionId!),
    enabled: Boolean(collectionId),
  });
  const saveMutation = useMutation({
    // 名前・説明・並び方を一回の編集で書く（表紙は変えない）。
    mutationFn: (input: WorkCollectionInput) => editShelfCollection(input.id ?? collectionId!, {
      kind: "describe",
      title: input.name,
      description: input.description ?? null,
      ordered: input.collectionKind === "ordered",
      name_source: input.nameSource ?? null,
    }),
    onSuccess: () => { void invalidateShelf(queryClient); form.close(); notifications.show({ color: "green", message: "コレクションを保存しました" }); },
    onError: (error) => notifications.show({ color: "red", title: "コレクションを保存できません", message: errorMessage(error) }),
  });

  useEffect(() => {
    if (!collectionId) navigate("/library?tab=collections", { replace: true });
  }, [collectionId, navigate]);

  if (!collectionId) return null;
  if (collectionQuery.isLoading) return <div className="page"><LoadingState label="コレクションを開いています" /></div>;
  if (!collectionQuery.data && MISSING.test(errorMessage(collectionQuery.error))) return (
    <div className="page"><EmptyState icon={Icons.collection} title="コレクションが見つかりません" description="削除したか、別のライブラリに切り替えています。" action={<Button variant="default" onClick={() => navigate("/library?tab=collections", { replace: true })}>コレクションの一覧を開く</Button>} /></div>
  );
  if (collectionQuery.error || !collectionQuery.data) return <div className="page"><ErrorState error={collectionQuery.error} retry={() => collectionQuery.refetch()} /></div>;
  return (
    <>
      <CollectionDetail
        collection={collectionQuery.data}
        readOnly={!runtime}
        onEdit={(assist = false) => { setRenameAssist(assist); form.open(); }}
        onChanged={(value) => {
          queryClient.setQueryData(queryKey, value);
          // 返却値が詳細の確定データなので、同じ詳細を直後に再取得しない。
          // 一覧と所属だけを同期する。
          void invalidateShelf(queryClient, queryKey);
        }}
      />
      <CollectionRenameModal
        opened={formOpened}
        collection={collectionQuery.data}
        busy={saveMutation.isPending}
        modelAssist={renameAssist}
        onClose={() => { setRenameAssist(false); form.close(); }}
        onSave={(input) => saveMutation.mutate(input)}
      />
    </>
  );
}

const MISSING = /コレクションが見つかりません/;
const SORT_NOTICE = "collection-sorted";

type MemberAction =
  | { type: "remove"; keys: WorkKey[] }
  | { type: "reorder"; keys: WorkKey[] }
  | { type: "add"; works: ShelfEntry[] }
  | { type: "sort"; mode: "published" | "episode" };

/** 棚の編集の一回を、作品の鍵で組む。 */
function shelfChange(action: MemberAction): ShelfCollectionChange {
  if (action.type === "remove") return { kind: "remove", works: action.keys };
  if (action.type === "reorder") return { kind: "reorder", works: action.keys };
  if (action.type === "sort") return { kind: "sort", by: action.mode };
  return { kind: "add", works: action.works.map(workKey) };
}

function CollectionDetail({ collection, readOnly: previewOnly, onEdit, onChanged }: { collection: WorkCollection; readOnly: boolean; onEdit: (assist?: boolean) => void; onChanged: (collection: WorkCollection) => void }) {
  // プレビューは見るだけ。書き換える操作は押せない。
  const readOnly = previewOnly;
  const editOff = readOnly;
  const editOnShelf = async (change: ShelfCollectionChange): Promise<WorkCollection> => {
    const value = await editShelfCollection(collection.id, change);
    if (!value) throw new Error("コレクションが見つかりません");
    return value;
  };
  const { engine: splitEngine } = useAssist("collection_split");
  const { engine: namingEngine } = useAssist("collection_naming");
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const [addOpened, addModal] = useDisclosure(false);
  const [coverOpened, coverModal] = useDisclosure(false);
  const [splitOpened, splitModal] = useDisclosure(false);
  // 束は作った時点で閉じない。新作が届けば、いま入っていない作品のなかに
  // この束へ入るべきものが出てくる。
  const [additionsOpened, additionsModal] = useDisclosure(false);
  const [view, setView] = useViewMode("collection-members");
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const ordered = collection.collectionKind === "ordered";

  // ページ番号は棚と同じ仕組みを使う。束の中身はすでに全件が手元にあるので、
  // 棚のようにサーバーへ問い直すのではなく、持っている配列を切るだけでよい。
  // 読み込み方はこの一覧ぶんだけを覚える。束は番号で飛びたいが棚は流し読み
  // したい、という分かれ方をするので、全部を一つの好みで縛らない。
  const [urlParams, setUrlParams] = useAppSearchParams();
  const [pagingMode] = usePagingMode("collection-members");
  const [pageSize] = usePageSize();
  const numberedPages = pagingMode === "pages";
  const {
    page: requestedPage,
    maxPage: maxDirectPage,
    limitNotice: pageLimitNotice,
    clearLimitNotice,
  } = useBoundedNumberedPage(numberedPages, urlParams, setUrlParams, pageSize);
  const memberCount = collection.members.length;
  const lastPage = Math.max(1, Math.ceil(memberCount / pageSize));
  // 束から作品を外すと最後のページが消えることがある。URL が残っていても、
  // 表示は必ず存在するページに収める。
  const currentPage = Math.min(requestedPage, lastPage);
  const memberWindow = numberedPages
    ? { start: (currentPage - 1) * pageSize, end: currentPage * pageSize }
    : undefined;
  const goToPage = (next: number) => {
    clearLimitNotice();
    const params = new URLSearchParams(urlParams);
    if (next > 1) params.set("page", String(next));
    else params.delete("page");
    setUrlParams(params);
  };

  const mutation = useMutation({
    // 同じ束への操作は直列に流す。並べ替えは押すたびに飛ぶので、走らせたままだと
    // 応答の到着順で決まってしまう。onSuccess はサーバが返した並びをそのまま
    // 確定させるため、遅れて届いた古い応答が画面と保存済みの並びを上書きしうる。
    scope: { id: `work-collection:${collection.id}` },
    mutationFn: async (action: MemberAction) => {
      return editOnShelf(shelfChange(action));
    },
    // 整列は手で決めた順を丸ごと書き換える。押す前の順を覚えておき、知らせから戻せるようにする。
    onMutate: () => {
      notifications.hide(SORT_NOTICE);
      return { before: collection.members.map(workKey) };
    },
    onSuccess: (value, action, { before }) => {
      onChanged(value);
      setSelected([]);
      if (action.type === "add") addModal.close();
      if (action.type === "remove") setSelectionMode(false);
      if (action.type === "sort") {
        notifications.show({
          id: SORT_NOTICE,
          color: "green",
          autoClose: 12_000,
          message: <Group justify="space-between" wrap="nowrap" gap="sm"><Text size="sm">並べ替えました</Text><Button size="compact-sm" variant="default" onClick={() => mutation.mutate({ type: "reorder", keys: before })}>元に戻す</Button></Group>,
        });
        return;
      }
      // 一つずつの並べ替えは、動いた行で分かる。押すたびに知らせを積まない。
      if (action.type !== "reorder") notifications.show({ color: "green", message: action.type === "add" ? `${formatNumber(action.works.length)}作品を追加しました` : action.type === "remove" ? `${formatNumber(action.keys.length)}作品をコレクションから外しました` : "" });
    },
    onError: (error) => notifications.show({ color: "red", title: "コレクションを変更できません", message: errorMessage(error) }),
  });
  // 分けた先は**新しい束**として作る。元の束は触らない — 分けるかどうかは
  // 案を見てから決めることで、押した瞬間に元が壊れてはいけない。
  // 分けた塊は新しいコレクションとして作る（元はそのまま）。位置は一覧の並び順（0 始まり）。
  const splitMutation = useMutation({
    mutationFn: async ({ name, positions }: { name: string; positions: number[] }) => {
      const members = positions.map((position) => collection.members[position]).filter((member) => member !== undefined);
      const created = await editShelfCollection(crypto.randomUUID(), {
        kind: "create",
        title: name,
        description: null,
        ordered: collection.collectionKind === "ordered",
        works: members.map(workKey),
      });
      if (!created) throw new Error("コレクションを作れません");
      return created;
    },
    onSuccess: (created) => {
      void invalidateShelf(queryClient);
      notifications.show({
        color: "green",
        message: `「${created.name}」を作りました。元のコレクションはそのままです`,
        onClick: () => navigate(`/collections/${created.id}`),
      });
    },
    onError: (error) => notifications.show({ color: "red", title: "分けられません", message: errorMessage(error) }),
  });

  // 探して選んだ作品を束へ入れる。作品の鍵で一回の編集として足す。
  const addFromSuggestions = useMutation({
    scope: { id: `work-collection:${collection.id}` },
    mutationFn: (candidates: CollectionAdditionCandidate[]) =>
      editOnShelf({ kind: "add", works: candidates.map(({ source, sourceId }) => ({ source, sourceId })) }),
    onSuccess: (value, candidates) => {
      onChanged(value);
      additionsModal.close();
      notifications.show({
        color: "green",
        message: `${formatNumber(candidates.length)}作品をコレクションに入れました`,
      });
    },
    onError: (error) => notifications.show({ color: "red", title: "コレクションに入れられません", message: errorMessage(error) }),
  });

  /**
   * 並び方を切り替える。
   *
   * 作るときの一度きりしか選べなかった。束は作ったあとで性格が変わる —
   * テーマのつもりで集めたら読む順が見えてきた、その逆もある。名前を
   * 付け直せるのと同じ理由で、これも直せるべきである。
   *
   * 並びそのものは失わない。メンバーは順序なしでも position を持ったままで、
   * 順序付きへ戻せば元の並びがそのまま効く。
   */
  const kindMutation = useMutation({
    mutationFn: (collectionKind: "ordered" | "unordered") =>
      editOnShelf({ kind: "describe", title: collection.name, description: collection.description, ordered: collectionKind === "ordered", name_source: null }),
    onSuccess: (value) => {
      onChanged(value);
      notifications.show({
        color: "green",
        message: value.collectionKind === "ordered"
          ? "順序付きにしました。並べ替えと整列が使えます"
          : "順序なしにしました。並びは覚えたままです",
      });
    },
    onError: (error) => notifications.show({ color: "red", title: "並び方を変えられません", message: errorMessage(error) }),
  });

  const coverMutation = useMutation({
    mutationFn: ({ input, coverWork, selection }: { input: WorkCollectionInput; coverWork: { source: string; sourceId: string } | null; selection?: string }) => editOnShelf({
      kind: "look",
      cover_work: input.coverMode === "single" && coverWork ? workKey(coverWork) : null,
      cover_mode: input.coverMode ?? null,
      cover_image: input.coverImagePath ?? null,
      ...(selection ? { cover_selection: selection } : {}),
    }),
    onSuccess: (value) => {
      onChanged(value);
      coverModal.close();
      notifications.show({ color: "green", message: "表紙を変えました" });
    },
    onError: (error) => notifications.show({ color: "red", title: "表紙を変えられません", message: errorMessage(error) }),
  });

  // 本文が取れていない作品も、一冊にはできない側に数える。行はあるが中身が
  // 無いので、そのまま入れると空の章になる。
  const emptyCount = collection.members.filter((member) => member.work && member.work.textLength === 0).length;
  const missingCount = collection.memberCount - collection.availableCount + emptyCount;
  const exportableCount = collection.availableCount - emptyCount;
  const epubMutation = useMutation({
    mutationFn: async (skipMissing: boolean) => {
      const outputDir = await openSingleDialog({ directory: true, title: "一冊にまとめたEPUBの出力先" });
      if (!outputDir) return null;
      // 画像最適化と組み方は、EPUB画面で決めたものをそのまま使う。ここだけ
      // 渡す口が塞がっていたので、**いちばん大きくなる本だけが無圧縮**だった。
      const settings = readExportSettings();
      return exportCollectionEpub(collection.id, "__auto__", outputDir, skipMissing, toCompressOptions(settings.compression), settings.writingMode);
    },
    onSuccess: (path) => { if (path) notifications.show({ color: "green", title: "一冊のEPUBを書き出しました", message: path }); },
    onError: (error) => notifications.show({ color: "red", title: "EPUBを書き出せません", message: errorMessage(error) }),
  });
  // 欠落は書き出しを塞ぐ理由にしない。設計提案 13-3 のとおり、除外して続けるか
  // 中止するかを利用者が選ぶ。確認は出力先ダイアログより前に出す。
  // 収録できない作品は、数ではなく題名で見せる。「3作品を除きます」だけでは、
  // 落ちるのが読みたかった一冊なのかどうかが分からない。
  const missingMembers = collection.members.filter(
    (member) => !member.work || member.work.textLength === 0,
  );
  const startEpubExport = () => {
    if (missingCount <= 0) { epubMutation.mutate(false); return; }
    modals.openConfirmModal({
      title: "未保存の作品があります",
      children: (
        <Stack gap="xs">
          <Text size="sm">
            「{collection.name}」の次の{formatNumber(missingCount)}作品は、ライブラリに無いか本文が取れていないため収録できません。
            これを除いて、残り{formatNumber(exportableCount)}作品で一冊にしますか？
          </Text>
          <NamedWorkList works={missingMembers} />
        </Stack>
      ),
      labels: { confirm: "除外して書き出す", cancel: "キャンセル" },
      onConfirm: () => epubMutation.mutate(true),
    });
  };

  const reorderTo = async (members: WorkCollectionMember[]): Promise<boolean> => {
    const previous = collection;
    // mosaic/spine は先頭4件から作る。本文の並びだけ先に動かして表紙を
    // 古いままにすると、保存中だけ二つの順序が同時に見えてしまう。
    const optimistic = optimisticCollectionOrder(collection, members);
    // 掴んだ瞬間に画面を動かし、保存に失敗したときだけ元へ戻す。
    onChanged(optimistic);
    try {
      await mutation.mutateAsync({ type: "reorder", keys: members.map(workKey) });
      return true;
    } catch {
      onChanged(previous);
      return false;
    }
  };

  const move = async (index: number, delta: number) => {
    const next = [...collection.members];
    const target = index + delta;
    if (target < 0 || target >= next.length) return false;
    [next[index], next[target]] = [next[target], next[index]];
    return reorderTo(next);
  };
  /** 掴んで運ぶ並べ替えは、抜いて差し込む。入れ替えではない。 */
  const dropAt = async (from: number, to: number) => {
    const next = [...collection.members];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    return reorderTo(next);
  };

  /**
   * 一括の整列。
   *
   * 束が大きくなるほど、1つずつ動かすのは現実的でなくなる。前後編が20組ある
   * 束を手で並べ直す人はいない。
   *
   * 判断は保存側でする。話数の語彙（周目・丸数字・part・先頭の `03：`）を
   * 画面側にも置くと、片方だけ直したときに黙ってずれる。
   */
  const sortBy = (mode: "published" | "episode") => mutation.mutate({ type: "sort", mode });

  const deleteCollection = () => modals.openConfirmModal({
    title: "コレクションを削除しますか？",
    children: <Text size="sm">作品そのものは削除されません。「{collection.name}」と、その並び順だけを削除します。</Text>,
    labels: { confirm: "削除する", cancel: "キャンセル" }, confirmProps: DANGER_CONFIRM,
    // 削除は、この画面のほかの編集と同じキャッシュに影響する。一覧だけを無効化すると、
    // 作品と作者のページの所属メニューはこのコレクションを数えたままになった。削除した
    // コレクション自身の項目は無効化ではなく取り除く。取り直しても、もうない行を
    // 求めるだけになる。
    onConfirm: async () => {
      try {
        await editShelfCollection(collection.id, { kind: "delete" });
        queryClient.removeQueries({ queryKey: ["shelf-collection", collection.id] });
        void invalidateShelf(queryClient);
        navigate("/library?tab=collections", { replace: true });
      } catch (error) { notifications.show({ color: "red", title: "削除できません", message: errorMessage(error) }); } },
  });

  // 外すと、手で決めた順番の位置も失う。一つでもまとめてでも、同じ確認を出す。
  const askRemove = (chosen: WorkCollectionMember[]) => {
    if (chosen.length === 0) return;
    modals.openConfirmModal({
      title: "コレクションから外しますか？",
      children: (
        <Stack gap="xs">
          <Text size="sm">
            次の{formatNumber(chosen.length)}作品を「{collection.name}」から外します。
            作品そのものはライブラリに残ります。
          </Text>
          <NamedWorkList works={chosen} />
        </Stack>
      ),
      labels: { confirm: "外す", cancel: "キャンセル" },
      confirmProps: DANGER_CONFIRM,
      onConfirm: () => mutation.mutate({ type: "remove", keys: chosen.map(workKey) }),
    });
  };
  const removeSelected = () => askRemove(collection.members.filter((member) => selectedSet.has(collectionMemberKey(member))));

  const assistItems = [
    {
      id: "collection_naming",
      label: "名前の候補",
      description: "題名とタグを見て名前と説明を提案します",
      enabled: !readOnly && Boolean(namingEngine),
      unavailableReason: readOnly ? "このコレクションは編集できません" : "設定で「コレクションの命名」を有効にすると使えます",
      onSelect: () => onEdit(true),
    },
    {
      id: "collection_split",
      label: "分け方の候補",
      description: "題名とタグを見て、分け方の候補を作ります",
      enabled: !editOff && collection.availableCount >= 4 && Boolean(splitEngine),
      unavailableReason: readOnly ? "このコレクションは編集できません" : collection.availableCount < 4 ? "4作品以上で利用できます" : "設定で「コレクションの分割案」を有効にすると使えます",
      onSelect: splitModal.open,
    },
  ];
  const headerHosted = usePageAssist(
    `collection-assist-${collection.id}`,
    "このコレクションで使えるAI機能",
    assistItems,
  );

  return (
    <div className="page page--contained page--members">
      <PageTrail parent="コレクション" to="/library?tab=collections" current={collection.name} />
      <Stack gap="md">
        {previewOnly && (
          <Alert color="gray">
            プレビューは閲覧専用です。コレクションの変更と書き出しはデスクトップアプリで利用できます。
          </Alert>
        )}
        <Paper withBorder className="collection-hero">
          <Group wrap="nowrap" align="flex-start" gap="md">
            <div className="collection-hero__cover">
              <CollectionCover collection={collection} variant="detail" />
            </div>
            <div className="collection-hero__copy">
              <div className="collection-hero__toprow">
                <Badge variant="light" color={ordered ? "piep" : "gray"}>{ordered ? "順序付き" : "順序なし"}</Badge>
                {/* どちらも束へ作品を入れる操作で、違うのは**誰が探すか**だけである。 */}
                <Group gap={6} wrap="nowrap" className="collection-hero__actions">
                  {!headerHosted && <AssistLauncher items={assistItems} />}
                  <Tooltip label="名前を付け直す"><Button variant="default" leftSection={<Icons.edit size={IconSize.menu} />} disabled={readOnly} onClick={() => onEdit(false)} aria-label="名前を付け直す"><span className="collection-hero__label">名前を付け直す</span></Button></Tooltip>
                  <Button
                    variant="default"
                    leftSection={<Icons.collectionSuggest size={IconSize.menu} />}
                    disabled={readOnly || collection.availableCount === 0}
                    onClick={additionsModal.open}
                  >
                    合う作品を探す
                  </Button>
                  <Button variant="default" leftSection={<Icons.add size={IconSize.menu} />} disabled={readOnly} onClick={addModal.open}>作品を追加</Button>
                <Menu position="bottom-end">
                  <Menu.Target>
                    <ActionIcon variant="default" size={36} aria-label="このコレクションのその他の操作"><Icons.more size={IconSize.nav} /></ActionIcon>
                  </Menu.Target>
                  <Menu.Dropdown>
                    <Menu.Label>並べ替え</Menu.Label>
                    {/* 並び方の切り替えは、それが効くものの隣に置く。
                        //
                        // 作るときの一度きりしか選べなかった。保存側は最初から
                        // 更新に対応していて、編集用の画面まで作ってあったのに、
                        // 編集の入口が名前だけのモーダルへ移ったときに置き去りに
                        // なっていた。
                        //
                        // ここに置くと、下の二つが灰色になっている理由も同時に
                        // 分かる。順序なしの束に「整列」は無い。 */}
                    <Menu.Item
                      leftSection={<Icons.collection size={IconSize.menu} />}
                      disabled={readOnly || kindMutation.isPending}
                      onClick={() => kindMutation.mutate(ordered ? "unordered" : "ordered")}
                    >
                      {ordered ? "順序なしにする" : "順序付きにする"}
                    </Menu.Item>
                    <Menu.Item leftSection={<Icons.sort size={IconSize.menu} />} disabled={readOnly || !ordered || collection.members.length < 2} onClick={() => sortBy("published")}>投稿日順に整列</Menu.Item>
                    <Menu.Item leftSection={<Icons.sort size={IconSize.menu} />} disabled={readOnly || !ordered || collection.members.length < 2} onClick={() => sortBy("episode")}>題名の連番順に整列</Menu.Item>
                    <Menu.Divider />
                    <Menu.Item leftSection={<Icons.imageFile size={IconSize.menu} />} disabled={editOff} onClick={coverModal.open}>表紙を変える</Menu.Item>
                    {/* 削除は最下部に大きく置いていた。押す機会より、押して
                        しまう機会のほうが多い場所だった。 */}
                    <Menu.Item color="red" leftSection={<Icons.delete size={IconSize.menu} />} disabled={readOnly} onClick={deleteCollection}>コレクションを削除</Menu.Item>
                  </Menu.Dropdown>
                </Menu>
                </Group>
              </div>
              <Text component="h1" className="collection-hero__title">{collection.name}</Text>
              <div className="entity-hero__facts">
                <b>{formatNumber(collection.memberCount)}作品</b>
                {missingCount > 0 && <Badge color="orange" variant="light">収録できない {formatNumber(missingCount)}</Badge>}
                <span>{formatNumber(collection.totalTextLength)}字</span>
                {collection.updatedAt && <span>変更 {formatDate(collection.updatedAt)}</span>}
              </div>
              {collection.description && <ExpandableText className="entity-description" maw={860} lines={2} label="説明">{collection.description}</ExpandableText>}
            </div>
          </Group>
          {collection.members.length > 0 && (
            <GroupContinue kind="collection" group={collection.id}>
              <Button variant="default" leftSection={<Icons.epub size={IconSize.menu} />} loading={epubMutation.isPending} disabled={previewOnly || exportableCount <= 0} onClick={startEpubExport}>一冊のEPUB</Button>
            </GroupContinue>
          )}
        </Paper>

        {collection.members.length === 0 ? (
          <Paper withBorder p="xl">
            <Stack align="center" gap="sm">
              <Icons.collection size={IconSize.hero} />
              <Text fw={700}>まだ作品が入っていません</Text>
              <Text size="sm" c="dimmed" ta="center">作品を追加すると、ここから順番に読み進めたり、一冊のEPUBにしたりできます。</Text>
              <Button disabled={readOnly} onClick={addModal.open}>作品を追加</Button>
            </Stack>
          </Paper>
        ) : (
          <>
            <div className="collection-member-toolbar">
              <Text component="h2" className="collection-member-toolbar__title">作品 <span>{formatNumber(memberCount)}</span></Text>
              <div className="collection-member-toolbar__tools">
                <PagingModeToggle scope="collection-members" />
                <SegmentedControl
                  className="view-mode-switch"
                  aria-label="コレクションの表示形式"
                  value={view}
                  onChange={(value) => setView(parseViewMode(value))}
                  data={[
                    { value: "gallery", label: <Tooltip label="カード"><Icons.viewGrid size={IconSize.menu} aria-label="カード表示" /></Tooltip> },
                    { value: "compact", label: <Tooltip label="リスト"><Icons.viewList size={IconSize.menu} aria-label="リスト表示" /></Tooltip> },
                  ]}
                />
                <Button variant="default" className="library-view-row__select" aria-label={selectionMode ? "複数選択を終了" : "複数選択"} aria-pressed={selectionMode} disabled={editOff} leftSection={<Icons.select size={IconSize.menu} />} onClick={() => { setSelectionMode(!selectionMode); setSelected([]); }}>選択</Button>
              </div>
            </div>

      {/* 画面では下に浮く。読み上げと Tab の順では一覧の前に置く。後ろだと、続きを読み込む一覧を越えられない。 */}
      {selectionMode && (
        <SelectionBar
          count={selected.length}
          allVisible={collection.members.every((member) => selectedSet.has(collectionMemberKey(member)))}
          visibleLabel="すべて選択"
          onToggleVisible={() => setSelected(collection.members.every((member) => selectedSet.has(collectionMemberKey(member))) ? [] : collection.members.map(collectionMemberKey))}
          onClear={() => setSelected([])}
          onLeave={() => { setSelectionMode(false); setSelected([]); }}
        >
          <DangerButton disabled={selected.length === 0 || mutation.isPending} onClick={removeSelected}>選んだ作品を外す</DangerButton>
        </SelectionBar>
      )}
            <CollectionMemberList
              members={collection.members}
              ordered={ordered}
              view={view}
              busy={readOnly || mutation.isPending}
              selectionMode={selectionMode}
              selected={selectedSet}
              onSelect={(id, next) => setSelected((current) => (next ? [...new Set([...current, id])] : current.filter((value) => value !== id)))}
              onMove={move}
              onDropAt={dropAt}
              onRemove={(member) => askRemove([member])}
              page={memberWindow}
            />

            {/* 番号で見るときだけ出す。「自動」のときは一覧が自分で続きを出す。 */}
            {numberedPages && memberCount > pageSize && (
              <ListPager
                scope="collection-members"
                hasNext={false}
                loading={false}
                loaded={memberWindow ? Math.min(memberWindow.end, memberCount) - memberWindow.start : memberCount}
                total={memberCount}
                onLoad={() => undefined}
                unit="作品"
                pages={{
                  current: currentPage,
                  size: pageSize,
                  onGoTo: goToPage,
                  maxDirectPage,
                  limitNotice: pageLimitNotice,
                }}
              />
            )}
          </>
        )}
      </Stack>


      {!readOnly && <CollectionAddWorksModal
        opened={addOpened}
        onClose={addModal.close}
        collection={collection}
        busy={mutation.isPending}
        onAdd={(works) => mutation.mutate({ type: "add", works })}
      />}
      {!readOnly && <CollectionAdditionsModal
        opened={additionsOpened}
        onClose={additionsModal.close}
        collection={collection}
        busy={mutation.isPending || addFromSuggestions.isPending}
        onAdd={(candidates) => addFromSuggestions.mutate(candidates)}
      />}
      {!editOff && <CollectionCoverModal
        opened={coverOpened}
        onClose={coverModal.close}
        collection={collection}
        busy={coverMutation.isPending}
        importImage={shelfImportEditImage}
        onSave={(input, coverWork, selection) => coverMutation.mutate({ input, coverWork, selection })}
      />}
      {!editOff && <CollectionSplitAssist
        opened={splitOpened}
        onClose={splitModal.close}
        collection={collection}
        onSplit={async (name, positions) => {
          const usable = positions.filter((position) => {
            const member = collection.members[position];
            return member !== undefined;
          });
          if (usable.length === 0) return false;
          try {
            await splitMutation.mutateAsync({ name, positions: usable });
            return true;
          } catch {
            // 失敗は splitMutation の onError が知らせる。案は窓に残す。
            return false;
          }
        }}
      />}
    </div>
  );
}
