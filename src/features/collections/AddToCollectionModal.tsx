import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Button,
  Group,
  Modal,
  Radio,
  ScrollArea,
  Stack,
  Text,
  TextInput,
  UnstyledButton,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ActionRow } from "@/components/ActionRow";
import { useAppNavigate } from "@/app/router";
import { EmptyState } from "@/components/AsyncState";
import { CollectionCover } from "@/components/CollectionCover";
import { errorMessage, formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { workCollectionsQueryOptions } from "./collectionQueries";
import { isTauriRuntime } from "@/services/dbApi";
import { editShelfCollection, invalidateShelf } from "@/features/library/shelf";
import type { ShelfWorkKey } from "@/services/shelfApi";
import type { CollectionKind } from "@/types/collections";

/**
 * 選んだ作品を束にする。
 *
 * 作品詳細と棚の複数選択で同じ操作を使う。長い名前や候補が多いときでも、
 * 選び先を確認してから追加を決められるようにする。
 *
 * 渡すのは作品の鍵（取得元と作品の番号）だけで、新しく作るときは投稿日順に並べる。
 */
export function AddToCollectionModal({
  opened,
  onClose,
  works,
  defaultName = "",
  startWithNew = true,
  includedCollectionIds,
  onSuggest,
}: {
  opened: boolean;
  onClose: () => void;
  /** 入れる作品（取得元と作品の番号）。 */
  works: ShelfWorkKey[];
  /** 新規作成の名前の初期値。作者ページなら作者名など。 */
  defaultName?: string;
  startWithNew?: boolean;
  includedCollectionIds?: string[];
  onSuggest?: () => void;
}) {
  const runtime = isTauriRuntime();
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const [target, setTarget] = useState(startWithNew ? "__new__" : "");
  const [name, setName] = useState("");
  const [kind, setKind] = useState<CollectionKind>("ordered");
  const [search, setSearch] = useState("");

  const count = works.length;
  const collectionsQuery = useQuery({ ...workCollectionsQueryOptions(), enabled: opened });
  const collections = collectionsQuery.data ?? [];
  const needle = search.trim().normalize("NFKC").toLowerCase();
  const shownCollections = needle
    ? collections.filter((collection) => collection.name.normalize("NFKC").toLowerCase().includes(needle))
    : collections;

  useEffect(() => {
    if (!opened) return;
    createdRef.current = null;
    setName(defaultName);
    setKind("ordered");
    setSearch("");
    // 読み込みが終わっても、利用者が選ぶまで既存の束へ勝手に切り替えない。
    setTarget(startWithNew ? "__new__" : "");
  }, [opened, defaultName, startWithNew]);

  const createdRef = useRef<Awaited<ReturnType<typeof editShelfCollection>>>(null);
  const mutation = useMutation({
    mutationFn: async () => {
      // 新しく作るときは投稿日順に並べて入れる。
      const sortNew = (created: Awaited<ReturnType<typeof editShelfCollection>>) => {
        createdRef.current = created;
        return created && kind === "ordered" ? editShelfCollection(created.id, { kind: "sort", by: "published" }) : created;
      };
      const saved = target === "__new__"
        // 作れたあとの並べ替えだけが失敗していたら、二つ目を作らずに続きから行う。
        ? createdRef.current ? await sortNew(createdRef.current) : await editShelfCollection(crypto.randomUUID(), { kind: "create", title: name.trim(), description: null, ordered: kind === "ordered", works })
            .then(sortNew)
        : await editShelfCollection(target, { kind: "add", works });
      if (!saved) throw new Error("コレクションが見つかりません");
      return saved;
    },
    onSuccess: (collection) => {
      void invalidateShelf(queryClient);
      onClose();
      notifications.show({
        color: "green",
        message: `「${collection.name}」に${formatNumber(count)}作品を追加しました`,
        onClick: () => navigate(`/collections/${collection.id}`),
      });
      if (target === "__new__") navigate(`/collections/${collection.id}`);
    },
    onError: (error) =>
      notifications.show({ color: "red", title: "コレクションに追加できません", message: errorMessage(error) }),
  });

  const blocked = useMemo(() => {
    if (collectionsQuery.isError) return "コレクションを読み込めません";
    if (count === 0) return "作品が選ばれていません";
    if (!target) return "追加先を選んでください";
    if (target === "__new__" && !name.trim()) return "名前を入力してください";
    if (includedCollectionIds?.includes(target)) return "追加済みです";
    return null;
  }, [collectionsQuery.isError, count, name, target, includedCollectionIds]);

  return (
    <Modal opened={opened} onClose={onClose} title={`${formatNumber(count)}作品をコレクションに追加`} size="lg">
      <Stack>
        {!runtime && <Alert color="gray">プレビューではコレクションの変更は保存されません。</Alert>}
        <Radio.Group value={target} onChange={setTarget}>
          <Stack gap={8}>
            <UnstyledButton
              className="collection-pick"
              data-selected={target === "__new__" || undefined}
              onClick={() => setTarget("__new__")}
            >
              <Radio value="__new__" aria-label="コレクションを作成" />
              <Icons.add size={IconSize.action} />
              <Text size="sm" fw={650}>コレクションを作成</Text>
            </UnstyledButton>

            {collectionsQuery.isError ? (
              <Alert color="red" title="コレクションを読み込めません">
                <Stack gap="xs">
                  <Text size="sm">{errorMessage(collectionsQuery.error)}</Text>
                  <Button size="compact-sm" variant="light" onClick={() => void collectionsQuery.refetch()}>
                    再読み込み
                  </Button>
                </Stack>
              </Alert>
            ) : collectionsQuery.isLoading ? (
              <Text size="sm" c="dimmed" p="sm">コレクションを読み込んでいます…</Text>
            ) : collections.length === 0 ? (
              <EmptyState
                icon={Icons.collection}
                title="まだコレクションはありません"
                description="上の「コレクションを作成」から始められます。"
              />
            ) : (
              <>
                <TextInput
                  label="コレクションを検索"
                  value={search}
                  onChange={(event) => setSearch(event.currentTarget.value)}
                  leftSection={<Icons.search size={IconSize.menu} />}
                />
                {shownCollections.length === 0 ? <Text size="sm" c="dimmed">一致するコレクションがありません。</Text> : (
                  <ScrollArea.Autosize mah="min(320px, 36dvh)" type="auto">
                    <Stack gap={6}>
                      {shownCollections.map((collection) => {
                        const included = includedCollectionIds?.includes(collection.id);
                        return (
                          <UnstyledButton
                            key={collection.id}
                            className="collection-pick"
                            data-selected={target === collection.id || undefined}
                            disabled={included}
                            onClick={() => setTarget(collection.id)}
                          >
                            <Radio value={collection.id} disabled={included} aria-label={`${collection.name}${included ? "（追加済み）" : "に追加"}`} />
                            <CollectionCover collection={collection} variant="card" className="collection-pick__cover" />
                            <span className="collection-pick__body">
                              {/* 長い名前の末尾も、同じ連載の別の束を見分ける手掛かりになる。 */}
                              <Text size="sm" fw={650}>{collection.name}</Text>
                              <Text size="xs" c="dimmed">
                                {included ? "追加済み・" : ""}{formatNumber(collection.memberCount)}作品・{formatNumber(collection.totalTextLength)}字
                              </Text>
                            </span>
                          </UnstyledButton>
                        );
                      })}
                    </Stack>
                  </ScrollArea.Autosize>
                )}
              </>
            )}
          </Stack>
        </Radio.Group>

        {target === "__new__" && (
          <Stack gap="xs">
            <TextInput
              label="名前"
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
              maxLength={200}
              required
              autoFocus
              data-autofocus
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing || blocked || !runtime || mutation.isPending) return;
                event.preventDefault();
                mutation.mutate();
              }}
              placeholder="前後編、非公式の連載、テーマなど"
            />
            <Radio.Group value={kind} onChange={(value) => setKind(value as CollectionKind)} label="並び方">
              <Group gap="lg" mt={4}>
                <Radio value="ordered" label="順序付き" />
                <Radio value="unordered" label="順序なし" />
              </Group>
            </Radio.Group>
            <Text size="xs" c="dimmed">
              投稿日の順に並びます。順番はコレクションの画面で変えられます。
            </Text>
          </Stack>
        )}

        <ActionRow>
          {onSuggest && <Button variant="subtle" leftSection={<Icons.collectionSuggest size={IconSize.menu} />} disabled={mutation.isPending} onClick={onSuggest}>関連作品から候補を作る</Button>}
          <Button variant="default" onClick={onClose}>キャンセル</Button>
          <Button
            disabled={Boolean(blocked) || !runtime}
            loading={mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {blocked ?? `${formatNumber(count)}作品を追加`}
          </Button>
        </ActionRow>
      </Stack>
    </Modal>
  );
}
