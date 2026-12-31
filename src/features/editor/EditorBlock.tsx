import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { ActionIcon, Box, Button, Group, Image, Menu, Select, Stack, Text, Textarea, TextInput, Tooltip } from "@mantine/core";
import type { UseFormReturnType } from "@mantine/form";
import { Icons, IconSize } from "@/lib/icons";
import { EditorNotice } from "@/features/editor/EditorNotice";
import { editorAssetUrl } from "@/features/editor/editorSource";
import {
  BLOCK_META,
  linkLabel,
  missingImageRef,
  withoutMissingImage,
  type EditorBlockType,
  type EditorBlockValue,
  type EditorValues,
} from "@/features/editor/editorModel";
import type { AssetEntry } from "@/types/library";

interface EditorBlockProps {
  index: number;
  block: EditorBlockValue;
  assets: AssetEntry[];
  total: number;
  form: UseFormReturnType<EditorValues, EditorValues, any>;
  active: boolean;
  allowPageBreak: boolean;
  dragging: boolean;
  dropTarget: boolean;
  /** 探している語と、いまの本文。探していないときは渡さない。 */
  markTerm?: string;
  markText?: string;
  /** このブロックの中で、いま見ている一致。無ければ -1。 */
  markCurrent: number;
  onActivate: (clientId: string, origin: "editor" | "preview") => void;
  onInsert: (type: EditorBlockType, index: number) => void;
  onImage: (index: number) => void;
  onPickImage: () => Promise<number | null>;
  onMove: (index: number, direction: -1 | 1) => void;
  onRemove: (index: number) => void;
  onUpdate: (index: number, patch: Partial<EditorBlockValue>) => void;
  onDragBegin: (index: number) => void;
  onDragEnter: (index: number) => void;
  onDragFinish: () => void;
}

/**
 * 本文の一つのブロック。ふだんは文章だけを読む列に見せ、選んだ物にだけ枠と操作を出す。
 * 左が種類と並べ替えの取っ手、右が追加・移動・削除。場所はいつも空けてあるので、
 * 選んでも本文の幅も高さも変わらない。
 */
export const EditorBlock = memo(function EditorBlock({ index, block, assets, total, form, active, allowPageBreak, dragging, dropTarget, markTerm, markText, markCurrent, onActivate, onInsert, onImage, onPickImage, onMove, onRemove, onUpdate, onDragBegin, onDragEnter, onDragFinish }: EditorBlockProps) {
  const meta = BLOCK_META[block.blockType];
  const asset = assets.find((item) => item.id === block.assetId);
  const { error, ...textInputProps } = form.getInputProps(`blocks.${index}.text`);
  /**
   * いま form が持っている、このブロックの値。
   *
   * `blocks` は打鍵では更新しない（毎打鍵で一覧全体が再描画されるため）。
   * 一方この一覧は仮想化されていて、窓から出た行は本当にアンマウントされる。
   * 画像とリンクのブロックは props から一度だけ状態の種を取るので、`blocks`
   * を渡していると、スクロールして戻ったときに入力前の値へ巻き戻って見えた。
   * 文章ブロックが `form.key` + defaultValue で form を読み直しているのと
   * 同じ考え方で、種も form から取る。
   */
  const liveBlock = form.getValues().blocks?.[index] ?? block;
  const textarea = (label: string, className?: string) => (
    <Box className={`editor-text ${className ?? ""}`}>
      {markTerm && <TextMarks text={markText ?? ""} term={markTerm} current={markCurrent} />}
      <Textarea
        autosize
        minRows={1}
        placeholder={block.blockType === "paragraph" ? "本文を入力…" : block.blockType === "heading" ? "見出し" : "引用文"}
        variant="unstyled"
        key={form.key(`blocks.${index}.text`)}
        {...textInputProps}
        onChange={(event) => {
          textInputProps.onChange?.(event);
          onUpdate(index, { text: event.currentTarget.value });
        }}
        aria-label={`${label} ${index + 1}`}
        aria-invalid={Boolean(error) || undefined}
      />
    </Box>
  );
  return (
    <div
      className="editor-block"
      data-type={block.blockType}
      data-active={active || undefined}
      data-invalid={Boolean(error) || undefined}
      data-dragging={dragging || undefined}
      data-drop-target={dropTarget || undefined}
      data-editor-block-id={block.clientId}
      onClick={() => onActivate(block.clientId, "editor")}
      onFocusCapture={() => onActivate(block.clientId, "editor")}
      onDragOver={(event) => { if (dragging) return; event.preventDefault(); onDragEnter(index); }}
      onDrop={(event) => { event.preventDefault(); onDragFinish(); }}
    >
      <div className="editor-block__side">
        {/* 取っ手はずっと描いてあったのに掴めなかった。掴めるようにする。 */}
        <Tooltip label="ドラッグで並べ替え"><Box
          component="span"
          className="editor-block__handle"
          draggable
          role="button"
          tabIndex={-1}
          aria-label={`ブロック ${index + 1}をドラッグで並べ替え`}
          onDragStart={(event: React.DragEvent) => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", String(index)); onDragBegin(index); }}
          onDragEnd={onDragFinish}
        >
          <Icons.drag size={15} />
        </Box></Tooltip>
        <span className="editor-block__kind">{meta.label}</span>
        <span className="editor-block__number">{index + 1}</span>
      </div>
      <div className="editor-block__content">
        <div className="editor-block__body">
          {block.blockType === "paragraph" && textarea("文章")}
          {block.blockType === "heading" && textarea("見出し", "editor-heading-input")}
          {block.blockType === "quote" && textarea("引用", "editor-quote-input")}
          {block.blockType === "separator" && <div className="editor-block__rule"><span>区切り線</span></div>}
          {block.blockType === "pageBreak" && <div className="editor-block__rule"><span>ここからpixivの次のページ</span></div>}
          {block.blockType === "image" && <ImageBlock asset={asset} assets={assets} value={liveBlock.assetId} caption={liveBlock.text} missingRef={missingImageRef(liveBlock.attrsJson)} onPick={onPickImage} onChange={(assetId) => {
            form.setFieldValue(`blocks.${index}.assetId`, assetId);
            // 取得できなかった絵の代わりを選んだら、その印と古い参照は外す。
            // 残すと、書き出しが選んだ絵ではなく元の壊れた参照を指す。
            const attrsJson = assetId && missingImageRef(liveBlock.attrsJson) !== null ? withoutMissingImage(liveBlock.attrsJson) : liveBlock.attrsJson;
            if (attrsJson !== liveBlock.attrsJson) form.setFieldValue(`blocks.${index}.attrsJson`, attrsJson);
            onUpdate(index, { assetId, attrsJson });
          }} onCaptionChange={(text) => { form.setFieldValue(`blocks.${index}.text`, text); onUpdate(index, { text }); }} />}
          {block.blockType === "link" && <LinkBlock url={liveBlock.text ?? ""} label={linkLabel(liveBlock.attrsJson)} invalid={Boolean(error)} onUrlBlur={() => form.validateField(`blocks.${index}.text`)} onUrlChange={(text) => { form.setFieldValue(`blocks.${index}.text`, text); onUpdate(index, { text }); }} onLabelChange={(label) => { const attrsJson = JSON.stringify({ label }); form.setFieldValue(`blocks.${index}.attrsJson`, attrsJson); onUpdate(index, { attrsJson }); }} />}
        </div>
        {error && <Text size="xs" c="red" role="alert" className="editor-block__error">{error}</Text>}
      </div>
      <div className="editor-block__actions">
        <Tooltip label="上へ"><ActionIcon size={26} variant="subtle" color="gray" disabled={index === 0} aria-label={`ブロック ${index + 1}を上へ`} onClick={() => onMove(index, -1)}><Icons.up size={IconSize.menu} /></ActionIcon></Tooltip>
        <Menu position="bottom-end" withinPortal><Menu.Target><Tooltip label="この下に追加"><ActionIcon size={26} variant="subtle" color="gray" aria-label="このブロックの下に追加"><Icons.add size={IconSize.menu} /></ActionIcon></Tooltip></Menu.Target><BlockMenuDropdown title="この下に追加" allowPageBreak={allowPageBreak} onInsert={(type) => onInsert(type, index + 1)} onImage={() => onImage(index + 1)} /></Menu>
        <Tooltip label="下へ"><ActionIcon size={26} variant="subtle" color="gray" disabled={index === total - 1} aria-label={`ブロック ${index + 1}を下へ`} onClick={() => onMove(index, 1)}><Icons.down size={IconSize.menu} /></ActionIcon></Tooltip>
        <Tooltip label="削除"><ActionIcon size={26} variant="subtle" color="red" aria-label={`ブロック ${index + 1}を削除`} onClick={() => onRemove(index)}><Icons.delete size={IconSize.menu} /></ActionIcon></Tooltip>
      </div>
    </div>
  );
});

/** 入力欄の文字の下に、一致した所の地だけを敷く。入力欄の中の文字には直に印を付けられない。 */
function TextMarks({ text, term, current }: { text: string; term: string; current: number }) {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let occurrence = 0;
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, cursor)) {
    nodes.push(text.slice(cursor, at), <mark key={at} data-current={occurrence === current || undefined}>{term}</mark>);
    cursor = at + term.length;
    occurrence += 1;
  }
  if (!occurrence) return null;
  return <div className="editor-text__marks" aria-hidden>{nodes}{text.slice(cursor)}</div>;
}

export function BlockInsertMenu({ label, allowPageBreak, onInsert, onImage }: { label: string; allowPageBreak: boolean; onInsert: (type: EditorBlockType) => void; onImage: () => void }) {
  return <Group justify="center" className="editor-insert-row"><Menu position="bottom" withinPortal><Menu.Target><Button size="compact-xs" variant="subtle" color="gray" leftSection={<Icons.add size={IconSize.inline} />}>{label}</Button></Menu.Target><BlockMenuDropdown title="ブロックを追加" allowPageBreak={allowPageBreak} onInsert={onInsert} onImage={onImage} /></Menu></Group>;
}

const INSERTABLE: { type: EditorBlockType; label?: string }[] = [
  { type: "paragraph" },
  { type: "heading" },
  { type: "quote" },
  { type: "link" },
  { type: "separator", label: "区切り線" },
  { type: "pageBreak", label: "pixiv改ページ" },
];

function BlockMenuDropdown({ title, allowPageBreak, onInsert, onImage }: { title: string; allowPageBreak: boolean; onInsert: (type: EditorBlockType) => void; onImage: () => void }) {
  return <Menu.Dropdown>
    <Menu.Label>{title}</Menu.Label>
    {INSERTABLE.filter(({ type }) => allowPageBreak || type !== "pageBreak").map(({ type, label }) => {
      const { icon: Icon, label: name } = BLOCK_META[type];
      return <Menu.Item key={type} leftSection={<Icon size={IconSize.menu} />} onClick={() => onInsert(type)}>{label ?? name}</Menu.Item>;
    })}
    <Menu.Divider />
    <Menu.Item leftSection={<Icons.insertImage size={IconSize.menu} />} onClick={onImage}>画像ファイルを追加</Menu.Item>
  </Menu.Dropdown>;
}

function ImageBlock({ asset, assets, value, caption, missingRef, onChange, onPick, onCaptionChange }: { asset?: AssetEntry; assets: AssetEntry[]; value: number | null | undefined; caption: string | null | undefined; missingRef: string | null; onChange: (value: number | null) => void; onPick: () => Promise<number | null>; onCaptionChange: (value: string) => void }) {
  const [assetId, setAssetId] = useState(value ?? null);
  const [captionValue, setCaptionValue] = useState(caption ?? "");
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const choose = (next: number | null) => { setAssetId(next); onChange(next); };
  const selectedAsset = assets.find((item) => item.id === assetId) ?? asset;
  return <Stack gap="xs">
    <Group wrap="nowrap" align="flex-start" gap="sm">
      <Box className="editor-image-preview">{selectedAsset ? <Image src={editorAssetUrl(selectedAsset)} alt="" w="100%" h="100%" fit="contain" /> : <Icons.imageFile size={IconSize.hero} />}</Box>
      <Stack flex={1} gap="xs" miw={0}>
        <Select size="xs" label="画像" placeholder="選択してください" searchable data={assets.filter((item) => item.mimeType?.startsWith("image/")).map((item) => ({ value: String(item.id), label: item.filename }))} value={assetId ? String(assetId) : null} onChange={(next) => choose(next ? Number(next) : null)} clearable />
        <TextInput size="xs" label="説明（省略できます）" value={captionValue} onChange={(event) => { setCaptionValue(event.currentTarget.value); onCaptionChange(event.currentTarget.value); }} />
      </Stack>
    </Group>
    {missingRef !== null && !assetId && <EditorNotice
      kind="warning"
      title="この画像は保存できていません"
      message={<>取得元の画像{missingRef ? ` ${missingRef}` : ""}を取り込めませんでした。画像を選ぶか、このブロックを削除してください。このままなら、読書画面には「取得できなかった画像」と出ます。</>}
      actions={<Button size="xs" variant="default" onClick={() => { void onPick().then((id) => { if (id !== null && mounted.current) choose(id); }); }}>PCの画像を選ぶ</Button>}
    />}
  </Stack>;
}

function LinkBlock({ url, label, invalid, onUrlChange, onUrlBlur, onLabelChange }: { url: string; label: string; invalid: boolean; onUrlChange: (value: string) => void; onUrlBlur: () => void; onLabelChange: (value: string) => void }) {
  const [urlValue, setUrlValue] = useState(url);
  const [labelValue, setLabelValue] = useState(label);
  return <Stack gap="xs">
    <TextInput size="xs" label="URL" placeholder="https://example.com/…" value={urlValue} error={invalid} onBlur={onUrlBlur} onChange={(event) => { setUrlValue(event.currentTarget.value); onUrlChange(event.currentTarget.value); }} leftSection={<Icons.link size={IconSize.menu} />} />
    <TextInput size="xs" label="表示名（省略できます）" placeholder="空欄ならURLを表示" value={labelValue} onChange={(event) => { setLabelValue(event.currentTarget.value); onLabelChange(event.currentTarget.value); }} />
  </Stack>;
}
