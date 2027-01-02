import { useCallback, useEffect, useEffectEvent, useMemo, useState, type ReactNode } from "react";
import { ActionIcon, Button, Divider, Group, Menu, Paper, Stack, Text, Tooltip } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useWorkspace } from "@/app/WorkspaceContext";
import { DANGER_CONFIRM } from "@/components/DangerButton";
import { NamedWorkList } from "@/components/NamedWorkList";
import { AddToCollectionModal } from "@/features/collections/AddToCollectionModal";
import { forgetReadingPositions } from "@/features/library/readingShelf";
import { invalidateShelf } from "@/features/library/shelf";
import { errorMessage, formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { isTyping } from "@/lib/isTyping";
import { getIpc } from "@/services/ipc";
import { shelfClearReadingPositions, shelfRemoveWork, shelfSetUserState } from "@/services/shelfApi";
import type { ShelfEntry } from "@/types/library";

/**
 * 作品の複数選択。ライブラリと、作者・シリーズの画面が同じ物を使う。
 *
 * 選んだ作品は ID ではなく作品ごと憶える。ページを移って一覧から外れても、選んだまま操作できる。
 */
export function useWorkSelection(items: ShelfEntry[]) {
  const [active, setActive] = useState(false);
  const [works, setWorks] = useState<ShelfEntry[]>([]);
  const ids = useMemo(() => new Set(works.map((work) => work.id)), [works]);
  const allVisible = items.length > 0 && items.every((work) => ids.has(work.id));
  // 描画をまたいで安定させ、一覧の描き直しのたびに新しい closure で memo 化した
  // カードが全部無効にならないようにする。
  const toggle = useCallback((work: ShelfEntry, next: boolean) => setWorks((current) => next
    ? (current.some((item) => item.id === work.id) ? current : [...current, work])
    : current.filter((item) => item.id !== work.id)), []);
  const clear = useCallback(() => setWorks([]), []);
  const leave = useCallback(() => { setActive(false); setWorks([]); }, []);
  const toggleVisible = () => setWorks((current) => {
    if (allVisible) {
      const loaded = new Set(items.map((work) => work.id));
      return current.filter((work) => !loaded.has(work.id));
    }
    const merged = new Map(current.map((work) => [work.id, work]));
    for (const work of items) if (!merged.has(work.id)) merged.set(work.id, work);
    return [...merged.values()];
  });
  return { active, setActive, works, ids, allVisible, toggle, toggleVisible, clear, leave };
}

export type WorkSelection = ReturnType<typeof useWorkSelection>;

/** 選択中の操作の帯。どの一覧でも画面の下に浮かせ、送っても手が届くようにする。 */
export function SelectionBar({ count, unit = "件", note, allVisible, visibleLabel = "表示中をすべて選択", onToggleVisible, onClear, onLeave, children }: {
  count: number;
  unit?: string;
  /** 「選択中」に続けて言うこと。 */
  note?: string;
  allVisible: boolean;
  visibleLabel?: string;
  onToggleVisible: () => void;
  onClear: () => void;
  onLeave: () => void;
  children: ReactNode;
}) {
  const leaveOnEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || isTyping(event.target)) return;
    // 窓やメニューが開いている間の Esc は、そちらを閉じるためのもの。
    if (document.querySelector("[role='dialog'], [role='menu']") || document.activeElement?.getAttribute("aria-expanded") === "true") return;
    onLeave();
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => leaveOnEscape(event);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);
  return (
    <Paper className="selection-bar" shadow="xl" withBorder p="sm" role="region" aria-label="複数選択の操作">
      <div className="selection-bar__inner">
        <Group gap="sm" wrap="nowrap" className="selection-bar__summary">
          <div className="selection-bar__count" data-empty={!count || undefined}>
            <Icons.confirm size={IconSize.action} strokeWidth={2.6} aria-hidden />
            <Text fw={750}>{formatNumber(count)}{unit}</Text>
            <Text size="xs" c="dimmed">選択中{note}</Text>
          </div>
          <Button variant="subtle" size="compact-sm" onClick={onToggleVisible}>{allVisible ? "表示中を解除" : visibleLabel}</Button>
          {count > 0 && <Button variant="subtle" color="gray" size="compact-sm" onClick={onClear}>すべて解除</Button>}
        </Group>
        <Group gap="xs" wrap="nowrap" className="selection-bar__actions">
          {children}
          <Divider orientation="vertical" h={26} mx={2} />
          <Tooltip label="複数選択を終了"><ActionIcon variant="subtle" color="gray" aria-label="複数選択を終了" onClick={onLeave}><Icons.cancel size={IconSize.nav} /></ActionIcon></Tooltip>
        </Group>
      </div>
    </Paper>
  );
}

/** 選んだ作品にできること。`reading` は読みかけの一覧で、そこから外す操作を足す。 */
export function WorkSelectionBar({ selection, reading = false }: { selection: WorkSelection; reading?: boolean }) {
  const queryClient = useQueryClient();
  const runtime = !getIpc().isPreview;
  const [collectOpened, collectModal] = useDisclosure(false);
  const { addToEpubQueue } = useWorkspace();
  const { works, leave } = selection;
  const count = works.length;
  // 棚では消さずに棚から外す（版・編集・コレクションの記録は残り、もう一度保存すると戻る）。
  const remove = useMutation({
    mutationFn: async (targets: ShelfEntry[]) => {
      if (!runtime) throw new Error("プレビューでは変更できません");
      for (const work of targets) await shelfRemoveWork(work.id);
      return targets.length;
    },
    onSuccess: (removed) => {
      notifications.show({ color: "green", message: `${formatNumber(removed)}件をライブラリから外しました` });
      leave();
    },
    onError: (error) => notifications.show({ color: "red", title: "外せません", message: errorMessage(error) }),
    onSettled: () => { void invalidateShelf(queryClient); },
  });
  const change = useMutation({
    mutationFn: async (action: "favorite" | "watch" | "unwatch") => {
      if (!runtime) return count;
      // 棚の利用者の状態は作品ごとの書き込み。順に書き、途中で失敗したらそこで止める。
      const state = action === "favorite" ? { favorite: true } : { watching: action === "watch" };
      for (const work of works) await shelfSetUserState(work.id, state);
      return works.length;
    },
    onSuccess: (changed, action) => {
      notifications.show({
        color: "green",
        message: action === "unwatch"
          ? `${formatNumber(changed)}件の更新監視をオフにしました`
          : `${formatNumber(changed)}件を${action === "favorite" ? "お気に入り" : "更新監視"}に追加しました`,
      });
      void invalidateShelf(queryClient);
      queryClient.invalidateQueries({ queryKey: ["library-shelf-counts"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: (error) => {
      // 途中まで書けたぶんは画面に出す。
      void invalidateShelf(queryClient);
      notifications.show({ color: "red", title: "一括操作に失敗しました", message: errorMessage(error) });
    },
  });
  const confirmRemove = () => modals.openConfirmModal({
    title: "選択した作品をライブラリから外しますか？",
    children: (
      <Stack gap="xs">
        <Text size="sm">
          次の{formatNumber(count)}件を一覧から外します。保存した版・編集・コレクションの記録は残り、もう一度保存すると戻ります。
        </Text>
        <NamedWorkList works={works} />
      </Stack>
    ),
    confirmProps: DANGER_CONFIRM, labels: { confirm: "外す", cancel: "キャンセル" },
    onConfirm: () => remove.mutate(works),
  });
  // 読みかけから外す。端末の記録と棚の読書位置を消す。
  const finishedWorks = works.filter((work) => work.reading === "finished");
  const forgetReading = async (mark: "reading" | "finished") => {
    const targets = mark === "finished" ? finishedWorks : works;
    let cleared = targets.length;
    if (runtime) {
      try {
        cleared = await shelfClearReadingPositions(targets.map((work) => work.id), mark);
      } catch (error) {
        notifications.show({ color: "red", title: mark === "finished" ? "未読に戻せません" : "読みかけから外せません", message: errorMessage(error) });
        return;
      } finally {
        void invalidateShelf(queryClient);
      }
    }
    targets.forEach((work) => forgetReadingPositions(work.id));
    notifications.show({ color: "piep", message: mark === "finished" ? `${formatNumber(cleared)}件を未読に戻しました` : `${formatNumber(cleared)}件を読みかけから外しました` });
    leave();
  };
  return (
    <>
      <AddToCollectionModal opened={collectOpened} onClose={collectModal.close} works={works.map((work) => ({ source: work.source, sourceId: work.sourceId }))} />
      <SelectionBar count={count} allVisible={selection.allVisible} onToggleVisible={selection.toggleVisible} onClear={selection.clear} onLeave={leave}>
        {/* 束ねる操作は、束の画面ではなく棚の側に置く。カードを見ながら選び、そのまままとめられるのが
            要点で、「入れたい作品の題名を思い出す」を要求しない。 */}
        <Button size="sm" variant="light" leftSection={<Icons.collection size={IconSize.menu} />} disabled={!count} onClick={collectModal.open}>コレクション</Button>
        <Button size="sm" variant="light" leftSection={<Icons.epubAdd size={IconSize.menu} />} disabled={!count} onClick={() => { addToEpubQueue(works.map((work) => work.id)); notifications.show({ color: "green", message: `${count}件をEPUBキューに追加しました` }); }}>EPUB</Button>
        <Menu position="top-end">
          <Menu.Target><Button size="sm" variant="default" rightSection={<Icons.more size={IconSize.menu} />} disabled={!count}>その他</Button></Menu.Target>
          <Menu.Dropdown>
            <Menu.Item leftSection={<Icons.favorite size={IconSize.menu} />} onClick={() => change.mutate("favorite")}>お気に入りに追加</Menu.Item>
            <Menu.Item leftSection={<Icons.watch size={IconSize.menu} />} onClick={() => change.mutate("watch")}>更新監視をオンにする</Menu.Item>
            {/* 追加できて解除できないのは片手落ちだった。 */}
            <Menu.Item leftSection={<Icons.pause size={IconSize.menu} />} onClick={() => change.mutate("unwatch")}>更新監視をオフにする</Menu.Item>
            {/* 読みかけの棚から降ろす口が、作品を消すことしか無かった。途中でやめた作品が、いつまでも
                棚に積まれ続けていた。 */}
            {reading && <Menu.Item leftSection={<Icons.read size={IconSize.menu} />} onClick={() => { void forgetReading("reading"); }}>読みかけから外す</Menu.Item>}
            {finishedWorks.length > 0 && <Menu.Item leftSection={<Icons.undo size={IconSize.menu} />} onClick={() => { void forgetReading("finished"); }}>未読に戻す</Menu.Item>}
            <Menu.Divider />
            <Menu.Item color="red" leftSection={<Icons.delete size={IconSize.menu} />} onClick={confirmRemove}>ライブラリから外す</Menu.Item>
          </Menu.Dropdown>
        </Menu>
      </SelectionBar>
    </>
  );
}
