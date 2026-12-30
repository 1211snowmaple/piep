import type { RefObject } from "react";
import { ActionIcon, Button, Group, Text, TextInput, Tooltip } from "@mantine/core";
import { Icons, IconSize } from "@/lib/icons";

/**
 * 本文の検索と置換。本文の列の上に場所を取って出し、本文を覆わない。
 * Enter で次、Shift+Enter で前の一致へ進む。
 */
export function EditorFind({ fieldRef, term, replacement, current, total, onTerm, onReplacement, onStep, onReplace, onReplaceAll, onClose }: {
  fieldRef: RefObject<HTMLInputElement | null>;
  term: string;
  replacement: string;
  /** 1 から数えた、いま見ている一致。無ければ 0。 */
  current: number;
  total: number;
  onTerm: (value: string) => void;
  onReplacement: (value: string) => void;
  onStep: (delta: 1 | -1) => void;
  onReplace: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
}) {
  return (
    <div className="editor-find" role="search" aria-label="本文の検索と置換" onKeyDown={(event) => { if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.stopPropagation(); onClose(); } }}>
      <TextInput
        ref={fieldRef}
        data-autofocus
        autoFocus
        size="xs"
        placeholder="本文から探す"
        aria-label="本文から探す"
        value={term}
        onChange={(event) => onTerm(event.currentTarget.value)}
        onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); onStep(event.shiftKey ? -1 : 1); } }}
        leftSection={<Icons.search size={IconSize.menu} />}
      />
      <Group gap={2} wrap="nowrap" justify="flex-end">
        <Text size="xs" c="dimmed" className="editor-find__count" role="status">{term ? (total ? `${current} / ${total}件` : "0件") : ""}</Text>
        <Tooltip label="前の一致へ (Shift+Enter)"><ActionIcon variant="subtle" color="gray" size={28} aria-label="前の一致へ" disabled={!total} onClick={() => onStep(-1)}><Icons.up size={IconSize.menu} /></ActionIcon></Tooltip>
        <Tooltip label="次の一致へ (Enter)"><ActionIcon variant="subtle" color="gray" size={28} aria-label="次の一致へ" disabled={!total} onClick={() => onStep(1)}><Icons.down size={IconSize.menu} /></ActionIcon></Tooltip>
        <Tooltip label="閉じる"><ActionIcon variant="subtle" color="gray" size={28} aria-label="検索を閉じる" onClick={onClose}><Icons.cancel size={IconSize.menu} /></ActionIcon></Tooltip>
      </Group>
      <TextInput size="xs" placeholder="置き換える文字（空なら削除）" aria-label="置き換える文字" value={replacement} onChange={(event) => onReplacement(event.currentTarget.value)} />
      <Group gap={6} wrap="nowrap" justify="flex-end">
        <Button size="xs" variant="default" disabled={!total} onClick={onReplace}>置換</Button>
        <Button size="xs" variant="default" disabled={!total} onClick={onReplaceAll}>すべて置換</Button>
      </Group>
    </div>
  );
}
