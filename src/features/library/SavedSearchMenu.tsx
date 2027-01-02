import { useRef, useState } from "react";
import { ActionIcon, Button, Menu, Modal, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ActionRow } from "@/components/ActionRow";
import { ClippedTooltip } from "@/components/ClippedTooltip";
import { DangerButton } from "@/components/DangerButton";
import { savedSearchSummary } from "@/features/library/libraryFilters";
import { errorMessage } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { deleteSavedSearch, upsertSavedSearch } from "@/services/savedSearchApi";
import type { SavedSearchRecord } from "@/types/library";

/** 保存した検索。今の条件を保存し、保存したものを開き、名前を直したり消したりする。 */
export function SavedSearchMenu({ saved, currentSummary, onSaveCurrent, onOpen }: {
  saved: SavedSearchRecord[];
  /** 今の条件の一行。保存すると何が残るかを、押す前に見せる。 */
  currentSummary: string;
  onSaveCurrent: () => void;
  onOpen: (record: SavedSearchRecord) => void;
}) {
  const [editing, editor] = useDisclosure(false);
  return (
    <>
      <Menu position="bottom-end" width={300} withinPortal>
        <Menu.Target><Tooltip label="保存した検索"><ActionIcon variant="default" size={36} aria-label="保存した検索"><Icons.saveSearch size={IconSize.action} /></ActionIcon></Tooltip></Menu.Target>
        <Menu.Dropdown>
          <Menu.Item leftSection={<Icons.saveSearch size={IconSize.menu} />} onClick={onSaveCurrent}>
            <Text size="sm">今の検索条件を保存</Text>
            <Text size="xs" c="dimmed" className="line-clamp-1">{currentSummary}</Text>
          </Menu.Item>
          {saved.length > 0 && <>
            <Menu.Divider />
            <Menu.Label>保存した検索</Menu.Label>
            {saved.map((item) => (
              <Menu.Item key={item.id} leftSection={<Icons.savedSearchItem size={IconSize.menu} />} onClick={() => onOpen(item)}>
                <Text size="sm" className="line-clamp-1">{item.name}</Text>
                <Text size="xs" c="dimmed" className="line-clamp-1">{savedSearchSummary(item)}</Text>
              </Menu.Item>
            ))}
            <Menu.Divider />
            <Menu.Item leftSection={<Icons.edit size={IconSize.menu} />} onClick={editor.open}>保存した検索を編集</Menu.Item>
          </>}
        </Menu.Dropdown>
      </Menu>
      <Modal opened={editing} onClose={editor.close} title="保存した検索を編集" size="lg">
        <Stack gap="xs">
          {saved.length === 0
            ? <Text size="sm" c="dimmed" ta="center" py="md">保存した検索はありません。</Text>
            : saved.map((item) => <SavedSearchRow key={item.id} item={item} />)}
          <ActionRow mt="sm"><Button variant="default" onClick={editor.close}>閉じる</Button></ActionRow>
        </Stack>
      </Modal>
    </>
  );
}

function SavedSearchRow({ item }: { item: SavedSearchRecord }) {
  const row = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["saved-searches"] });
  const [name, setName] = useState(item.name);
  const rename = useMutation({
    mutationFn: (next: string) => upsertSavedSearch({ id: item.id, name: next, query: item.query, paramsJson: item.paramsJson }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: () => deleteSavedSearch(item.id),
    onSuccess: async () => {
      // 行と一緒に焦点も消える。次の行の名前か、最後の一件なら「閉じる」へ移す。
      const next = row.current?.nextElementSibling;
      await refresh();
      next?.querySelector<HTMLElement>("input, button")?.focus();
      notifications.show({ color: "gray", message: `「${item.name}」を削除しました` });
    },
    onError: (error) => notifications.show({ color: "red", title: "削除できません", message: errorMessage(error) }),
  });
  const trimmed = name.trim();
  const commit = () => {
    // 空の名前では保存できない。消した拍子に名前を失わせず、元へ戻す。
    if (!trimmed) { setName(item.name); rename.reset(); return; }
    if (trimmed !== item.name && !rename.isPending) rename.mutate(trimmed);
  };
  const summary = savedSearchSummary(item);
  return (
    <div ref={row} className="saved-search-row">
      <TextInput
        aria-label={`「${item.name}」の名前`}
        value={name}
        maxLength={80}
        error={rename.error ? errorMessage(rename.error) : undefined}
        onChange={(event) => setName(event.currentTarget.value)}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); commit(); } }}
      />
      <ClippedTooltip label={summary}><Text size="xs" c="dimmed" className="line-clamp-1">{summary}</Text></ClippedTooltip>
      <DangerButton size="compact-xs" loading={remove.isPending} aria-label={`「${item.name}」を削除`} leftSection={<Icons.delete size={IconSize.inline} />} onClick={() => remove.mutate()}>削除</DangerButton>
    </div>
  );
}
