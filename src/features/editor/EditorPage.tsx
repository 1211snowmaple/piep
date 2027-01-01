import { ReturnFocus } from "@/components/ReturnFocus";
import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { ActionIcon, Alert, Badge, Box, Button, Group, Menu, ScrollArea, Switch, Text, TextInput, Tooltip } from "@mantine/core";
import { useForm } from "@mantine/form";
import { modals } from "@mantine/modals";
import { useDisclosure, useHotkeys, useLocalStorage } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Icons, IconSize } from "@/lib/icons";
import { useAppNavigate, useReturnTo, useRouteParams } from "@/app/router";
import { ErrorState, LoadingState } from "@/components/AsyncState";
import { errorMessage, formatClock, formatNumber } from "@/lib/format";
import { registerUnsavedGuard } from "@/lib/unsavedGuard";
import { renderNotation, renderNotationLines } from "@/features/editor/notation";
import { ProofreadPanel, buildProofreadBatches, replaceOnce, useProofread, type ProofreadItem } from "@/features/editor/ProofreadPanel";
import { AssistLauncher, type AssistLauncherItem } from "@/features/assist/AssistLauncher";
import { useAssist } from "@/features/assist/useAssist";
import { usePageAssist } from "@/app/PageAssistContext";
import { PROOFREAD_BATCH_CHARS } from "@/services/assistApi";
import { getIpc } from "@/services/ipc";
import { shelfRouteWorkId } from "@/services/shelfApi";
import { comparableText, editorAssetUrl, shelfEditorSource, type EditorDoc } from "@/features/editor/editorSource";
import { BlockInsertMenu, EditorBlock } from "@/features/editor/EditorBlock";
import { EditorFind } from "@/features/editor/EditorFind";
import { EditorNotice } from "@/features/editor/EditorNotice";
import {
  BLOCK_META,
  editorType,
  findHits,
  isSafeDocumentLink,
  isTextBlock,
  linkLabel,
  makeBlock,
  missingImageRef,
  persistedType,
  type EditorBlockType,
  type EditorBlockValue,
  type EditorValues,
} from "@/features/editor/editorModel";
import { RevisionDiffModal } from "@/components/RevisionDiff";
import { openSingleDialog } from "@/services/dialogApi";
import type { AssetEntry, WorkBlockInput } from "@/types/library";
import { DANGER_CONFIRM } from "@/components/DangerButton";

/**
 * 取り消しのための控え1つぶん。
 *
 * `textual` は「文字そのものを書き換えた操作」の印。一括置換を取り消すときは
 * 控えた文字へ戻し、並べ替えや削除を取り消すときは、そのあとに書いた文字を
 * そのまま残す。区別が無かったころは、段落を1つ戻すだけで、そのあとに
 * 書いた一段落が消えていた。
 */
interface HistoryEntry { blocks: EditorBlockValue[]; textual: boolean }
interface EditorSaveSnapshot {
  values: EditorValues;
  persistedBlocks: WorkBlockInput[];
  fingerprint: string;
  /** 取得元の題を書き換えるとき。同じなら端末側で落とすので残らない。 */
  title?: string;
  /** 自動保存。押していないものを知らせても、手が止まるだけ。 */
  silent?: boolean;
}

/** 保存に出せる形かどうか。自動保存が、書きかけを弾かれて騒がないための判断。 */
function blocksAreSavable(values: EditorValues): boolean {
  return values.blocks.every((block) => {
    if (isTextBlock(block)) return Boolean(String(block.text ?? "").trim());
    if (block.blockType === "link") return isSafeDocumentLink(block.text);
    return true;
  });
}
interface StatsHandle { refresh: () => void }
interface PreviewHandle {
  updateBlock: (index: number, patch: Partial<EditorBlockValue>) => void;
}

/**
 * 読み込んだ画像の縦横。src ごとに一度だけ測る。
 *
 * 画像の行は、読み込むまで高さが 0 で、読み込んだ瞬間に数百px伸びる。
 * 仮想化された一覧ではその伸びがスクロールの途中に起き、下の行が一斉に
 * ずれて引っ掛かって見えた。縦横が分かっていれば、読み込む前から枠を取れる。
 */
const imageSizes = new Map<string, { width: number; height: number }>();
/** 紙面の左右の余白。`.editor-preview-document` の padding と同じ値。 */
const PREVIEW_PADDING = 32;
/** プレビューの本文幅。`.editor-preview-document` の幅と余白から出す概算。 */
const previewContentWidth = (viewportWidth: number) => {
  const page = Math.min(viewportWidth, 760);
  return Math.max(120, page - PREVIEW_PADDING * 2);
};
/** 縦横が分かっている画像を、CSS と同じ規則で収めた高さ（幅は本文幅まで、高さは画面の65%まで）。 */
const fittedImageHeight = (size: { width: number; height: number }, contentWidth: number) => {
  const ratio = size.width / size.height;
  const width = Math.min(contentWidth, size.width, window.innerHeight * 0.65 * ratio);
  return width / ratio;
};
const estimatePreviewBlockSize = (type?: EditorBlockType, imageSrc?: string | null, contentWidth = 560) => {
  if (type === "image") {
    const size = imageSrc ? imageSizes.get(imageSrc) : undefined;
    // 図の上下の余白（2em ずつ）を足す。
    return size ? Math.round(fittedImageHeight(size, contentWidth) + 64) : 300;
  }
  if (type === "link") return 96;
  if (type === "separator" || type === "pageBreak") return 60;
  if (type === "heading") return 78;
  return 110;
};
const estimateEditorBlockSize = (type?: EditorBlockType) => {
  if (type === "image" || type === "link") return 150;
  return 66;
};
function createEditorSaveSnapshot(values: EditorValues): EditorSaveSnapshot {
  const clonedValues = { blocks: values.blocks.map((block) => ({ ...block })) };
  return {
    values: clonedValues,
    persistedBlocks: clonedValues.blocks.map(({ clientId: _clientId, blockType, ...block }) => ({ ...block, blockType: persistedType(blockType) })),
    fingerprint: JSON.stringify(clonedValues),
  };
}

export default function EditorPage() {
  const returnTo = useReturnTo();
  const navigate = useAppNavigate();
  const { workId } = useRouteParams("/editor/:workId");
  const nativeActions = !getIpc().isPreview;
  const idFromRoute = shelfRouteWorkId(workId);
  const source = useMemo(() => shelfEditorSource(idFromRoute), [idFromRoute]);
  const id = source.key;
  const queryClient = useQueryClient();
  // 段は最初に届いた中身から作るので、前に開いたときの覚えを使わない（画面を離れたら捨てる）。
  // 覚えていると、作品の画面で反映を戻した後に開いても前の編集で始まってしまう。
  const query = useQuery({ queryKey: ["editor-document", id], queryFn: source.load, enabled: source.ready, gcTime: 0 });
  const [dirty, setDirty] = useState(false);
  const savedFingerprintRef = useRef("");
  const savedTitleRef = useRef("");
  const titleRef = useRef("");
  const [blocks, setBlocks] = useState<EditorBlockValue[]>([]);
  const form = useForm<EditorValues>({
    mode: "uncontrolled",
    initialValues: { blocks: [] },
    validate: {
      blocks: {
        text: (value, values, path) => {
          const block = values.blocks[Number(path.split(".")[1])];
          if (!block) return null;
          if (isTextBlock(block) && !String(value ?? "").trim()) return `${BLOCK_META[block.blockType].label}を入力してください`;
          if (block.blockType === "link") {
            if (!isSafeDocumentLink(value)) return "http:// または https:// から始まるURLを入力してください";
          }
          return null;
        },
      },
    },
    validateInputOnBlur: true,
    onValuesChange: (values) => {
      setDirty(JSON.stringify(values) !== savedFingerprintRef.current || titleRef.current !== savedTitleRef.current);
      // 探している間だけ描き直す。件数と印を、いま打っている本文に合わせる。
      if (findingRef.current) setTyped((value) => value + 1);
    },
  });
  const findingRef = useRef(false);
  const [, setTyped] = useState(0);
  const [syncScroll, setSyncScroll] = useLocalStorage({ key: "piep.editor-scroll-sync", defaultValue: true });
  const [autoSave, setAutoSave] = useLocalStorage({ key: "piep.editor-autosave", defaultValue: true });
  // 取り消しのための控え。**文章を扱う画面に取り消しが無い**というのが、
  // この編集画面でいちばん痛い欠けだった。段落を一つ消すと戻す手立ては
  // どこにも無く、書き直すしかなかった。
  const historyRef = useRef<HistoryEntry[]>([]);
  const futureRef = useRef<HistoryEntry[]>([]);
  const [historyDepth, setHistoryDepth] = useState({ undo: 0, redo: 0 });
  // 行を作り直させるための世代。取り消しと一括置換のあとだけ進む。
  const [generation, setGeneration] = useState(0);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  // 保存した下書きがまだ反映されていないこと。読み直した文書にも出るが、
  // 届くまでの間（とブラウザのデモ）に「反映」が押せなくならないよう手元でも持つ。
  const [draftSavedHere, setDraftSavedHere] = useState(false);
  /** 自動保存が、整っていない書きかけのために止まっている。 */
  const [autoSaveBlocked, setAutoSaveBlocked] = useState(false);
  const [proofreadOpened, proofreadPanel] = useDisclosure(false);
  const [findOpened, findPanel] = useDisclosure(false);
  const [findTerm, setFindTerm] = useState("");
  const [replaceTerm, setReplaceTerm] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const findFieldRef = useRef<HTMLInputElement>(null);
  /** 直前の保存・反映の失敗。できるまで本文の上に残す。 */
  const [failure, setFailure] = useState<{ action: "draft" | "publish"; message: string } | null>(null);
  const [comparison, setComparison] = useState<{ before: { version: number; text: string }; after: { version: number; text: string }; afterLabel?: string } | null>(null);
  // 取得元が付けた題を直せるようにする。誤字のある題を直す手立てが無かった。
  const [title, setTitle] = useState("");
  const [activeBlock, setActiveBlock] = useState<string | null>(null);
  const editorScrollRef = useRef<HTMLDivElement>(null);
  const previewScrollRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<PreviewHandle>(null);
  const statsRef = useRef<StatsHandle>(null);
  // 位置を合わせにいくのは、利用者がいま触っている側だけ。両側が互いを
  // 動かしていたころは、相手の欄が画像の高さを測り直して動いたぶんが
  // 跳ね返り、スクロール中の欄が引き戻されていた。
  const syncLeaderRef = useRef<"editor" | "preview" | null>(null);
  const editorVirtualizer = useVirtualizer({
    count: blocks.length,
    getScrollElement: () => editorScrollRef.current,
    getItemKey: (index) => blocks[index]?.clientId ?? index,
    estimateSize: (index) => estimateEditorBlockSize(blocks[index]?.blockType),
    initialRect: { width: 760, height: 800 },
    overscan: 6,
  });

  const alignMatchingBlock = useCallback((target: "editor" | "preview", clientId: string) => {
    if (target === "editor") {
      const index = blocks.findIndex((block) => block.clientId === clientId);
      if (index >= 0) editorVirtualizer.scrollToIndex(index, { align: "start" });
      return;
    }
    const viewport = previewScrollRef.current;
    if (!viewport) return;
    const attribute = "data-preview-block-id";
    const element = viewport.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(clientId)}"]`);
    if (!element) return;
    const viewportRect = viewport.getBoundingClientRect();
    const elementRect = element.getBoundingClientRect();
    viewport.scrollTop += elementRect.top - viewportRect.top - 20;
  }, [blocks, editorVirtualizer]);

  const activateBlock = useCallback((clientId: string, origin: "editor" | "preview") => {
    setActiveBlock(clientId);
    if (!syncScroll) return;
    syncLeaderRef.current = origin;
    alignMatchingBlock(origin === "editor" ? "preview" : "editor", clientId);
  }, [alignMatchingBlock, syncScroll]);

  useEffect(() => {
    if (!query.data || form.initialized) return;
    const nextBlocks = query.data.blocks.map((block) => ({ clientId: crypto.randomUUID(), blockType: editorType(block.blockType), text: block.text, assetId: block.assetId, attrsJson: block.attrsJson }));
    const nextTitle = query.data.draftRevision?.title ?? query.data.work.title;
    savedFingerprintRef.current = JSON.stringify({ blocks: nextBlocks });
    savedTitleRef.current = nextTitle;
    titleRef.current = nextTitle;
    form.initialize({ blocks: nextBlocks });
    setBlocks(nextBlocks);
    // 下書きが題を持っていればそれ、無ければいま表示されている題。
    // `work.title` は反映済みの編集を含んだ「読み手に見えている題」。
    setTitle(nextTitle);
    setDirty(false);
  }, [form, query.data]);
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);
  // デスクトップのウィンドウを閉じても `beforeunload` は起きないので、同じ状態を
  // ネイティブの閉じる前の guard にも登録する。
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!syncScroll) return;
    const editorViewport = editorScrollRef.current;
    const previewViewport = previewScrollRef.current;
    if (!editorViewport || !previewViewport) return;
    let frame = 0;
    const observe = (origin: "editor" | "preview") => {
      // 相手に動かされて起きたスクロールでは、相手を動かし返さない。
      if (syncLeaderRef.current !== origin) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const viewport = origin === "editor" ? editorViewport : previewViewport;
        const attribute = origin === "editor" ? "data-editor-block-id" : "data-preview-block-id";
        const rect = viewport.getBoundingClientRect();
        // 横は欄の中央で拾う。左端から 40px の位置は、プレビューでは紙面の
        // 外側の余白に当たり、狭い窓ではどのブロックも拾えず同期が止まっていた。
        const point = document.elementFromPoint(rect.left + rect.width / 2, rect.top + Math.min(42, rect.height / 2));
        // 段落の下の余白は行（仮想化の枠）に属し、ブロックの外になる。そこに
        // 当たったときは、その行のブロックを採る。
        const current = point?.closest<HTMLElement>(`[${attribute}]`)
          ?? point?.closest<HTMLElement>("[data-index]")?.querySelector<HTMLElement>(`[${attribute}]`);
        const clientId = current?.getAttribute(attribute);
        if (current && clientId && viewport.contains(current)) activateBlock(clientId, origin);
      });
    };
    const onEditorScroll = () => observe("editor");
    const onPreviewScroll = () => observe("preview");
    // 操作の手がかり。スクロールバーは viewport の外（ScrollArea の根）にある
    // ので、根で受ける。
    const leadEditor = () => { syncLeaderRef.current = "editor"; };
    const leadPreview = () => { syncLeaderRef.current = "preview"; };
    const editorRoot = editorViewport.parentElement ?? editorViewport;
    const previewRoot = previewViewport.parentElement ?? previewViewport;
    const intents = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
    for (const type of intents) {
      editorRoot.addEventListener(type, leadEditor, { passive: true, capture: true });
      previewRoot.addEventListener(type, leadPreview, { passive: true, capture: true });
    }
    editorViewport.addEventListener("scroll", onEditorScroll, { passive: true });
    previewViewport.addEventListener("scroll", onPreviewScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      for (const type of intents) {
        editorRoot.removeEventListener(type, leadEditor, { capture: true });
        previewRoot.removeEventListener(type, leadPreview, { capture: true });
      }
      editorViewport.removeEventListener("scroll", onEditorScroll);
      previewViewport.removeEventListener("scroll", onPreviewScroll);
    };
  }, [activateBlock, blocks.length, proofreadOpened, syncScroll]);

  const persistSnapshot = async (snapshot: EditorSaveSnapshot) => {
    if (!query.data) throw new Error("編集データがありません");
    await source.saveDraft(query.data, snapshot.title ?? null, snapshot.persistedBlocks);
  };
  const clearDirtyIfCurrent = (snapshot: EditorSaveSnapshot) => {
    savedFingerprintRef.current = snapshot.fingerprint;
    savedTitleRef.current = snapshot.title ?? "";
    form.resetDirty(snapshot.values);
    setDirty(titleRef.current !== savedTitleRef.current || JSON.stringify(form.getValues()) !== savedFingerprintRef.current);
  };
  const saveMutation = useMutation({
    mutationFn: persistSnapshot,
    onSuccess: (_revision, snapshot) => {
      clearDirtyIfCurrent(snapshot);
      setFailure(null);
      setSavedAt(new Date());
      setDraftSavedHere(true);
      // 自動保存は黙って済ませる。押していない保存をそのつど知らせても、
      // 目と手が止まるだけで、伝わるものが増えるわけではない。
      if (!snapshot.silent) notifications.show({ color: "green", icon: <Icons.confirm size={IconSize.menu} />, title: "下書きを保存しました", message: "読書画面とEPUBの本文はまだ変わりません" });
      source.afterSave(queryClient);
    },
    onError: (error) => setFailure({ action: "draft", message: errorMessage(error) }),
  });
  /**
   * 書きかけを捨てて、取り込んだままの本文（反映中ならその版）へ戻す。
   *
   * 自動保存が下書きを作ったあとは、編集画面を開くたびにその書きかけが出る。
   * 元の本文に戻る道が、手で全部打ち直すことしか無かった。
   */
  const resetMutation = useMutation({
    mutationFn: async (kind: "discard" | "restart") => ({ kind, fresh: await (kind === "discard" ? source.discard() : source.restart()) }),
    onSuccess: ({ kind, fresh }: { kind: "discard" | "restart"; fresh: EditorDoc }) => {
      // form は一度きりしか初期化できないので、値と行の id を入れ替えて
      // 組み直す。id が変わると入力欄が作り直され、消したはずの書きかけが
      // 画面に残らない。
      const nextBlocks = fresh.blocks.map((block) => ({ clientId: crypto.randomUUID(), blockType: editorType(block.blockType), text: block.text, assetId: block.assetId, attrsJson: block.attrsJson }));
      const nextTitle = fresh.draftRevision?.title ?? fresh.work.title;
      savedFingerprintRef.current = JSON.stringify({ blocks: nextBlocks });
      savedTitleRef.current = nextTitle;
      titleRef.current = nextTitle;
      form.setValues({ blocks: nextBlocks });
      form.resetDirty({ blocks: nextBlocks });
      setBlocks(nextBlocks);
      setTitle(nextTitle);
      setDirty(false);
      historyRef.current = [];
      futureRef.current = [];
      setHistoryDepth({ undo: 0, redo: 0 });
      setAutoSaveBlocked(false);
      setDraftSavedHere(false);
      setFailure(null);
      setSavedAt(null);
      queryClient.setQueryData(["editor-document", id], fresh);
      source.afterSave(queryClient);
      notifications.show(kind === "discard"
        ? { color: "green", title: "下書きを破棄しました", message: fresh.activeRevision ? "反映済みの編集版に戻しました" : "取り込んだままの本文に戻しました" }
        : { color: "green", title: `第${fresh.work.currentVersion}版の本文を開きました`, message: fresh.activeRevision ? "反映するまで、読書画面とEPUBには今の編集版が出ます" : undefined });
    },
    onError: (error, kind) => notifications.show({ color: "red", title: kind === "discard" ? "下書きを破棄できません" : "新しい本文を開けません", message: errorMessage(error) }),
  });
  const publishMutation = useMutation({
    mutationFn: async (snapshot: EditorSaveSnapshot) => {
      if (!query.data) throw new Error("編集データがありません");
      await source.publish(query.data, snapshot.title ?? null, snapshot.persistedBlocks);
    },
    // 反映は本文を差し替えるので、読む画面・一覧の字数と版の印も古くする（`afterPublish`）。
    onSuccess: (_revision, snapshot) => { clearDirtyIfCurrent(snapshot); setFailure(null); setDraftSavedHere(false); notifications.show({ color: "green", title: "編集版を反映しました", message: "読書画面とEPUBが、この内容になります" }); source.afterPublish(queryClient); },
    onError: (error) => setFailure({ action: "publish", message: errorMessage(error) }),
  });
  /**
   * 出せなかった理由を、その場で言う。
   *
   * 一覧は仮想化されているので、画面の外にあるブロックの赤字は誰にも見えない。
   * 何も起きないボタンになっていたのを、どのブロックが止めているかを告げて、
   * そこへ連れて行くように変えた。
   */
  const reportInvalid = useCallback((errors: Record<string, React.ReactNode>) => {
    const path = Object.keys(errors)[0];
    const index = Number(path?.split(".")[1]);
    const detail = typeof errors[path] === "string" ? errors[path] : "入力を確かめてください";
    notifications.show({
      color: "red",
      title: "まだ保存できません",
      message: Number.isSafeInteger(index) ? `${index + 1}番目のブロック：${detail}` : String(detail),
    });
    if (!Number.isSafeInteger(index)) return;
    syncLeaderRef.current = "editor";
    editorVirtualizer.scrollToIndex(index, { align: "center" });
    const block = form.getValues().blocks[index];
    if (block) setActiveBlock(block.clientId);
  }, [editorVirtualizer, form]);
  const submitDraft = useCallback(() => {
    form.onSubmit((values) => saveMutation.mutate({ ...createEditorSaveSnapshot(values), title }), reportInvalid)();
  }, [form, reportInvalid, saveMutation, title]);
  const submitPublish = useCallback(() => {
    form.onSubmit((values) => publishMutation.mutate({ ...createEditorSaveSnapshot(values), title }), reportInvalid)();
  }, [form, publishMutation, reportInvalid, title]);
  const busy = saveMutation.isPending || publishMutation.isPending || resetMutation.isPending;

  // 離れる前の「保存して移動」。登録は一度だけなので、最新の中身は ref を通して呼ぶ。
  const saveBeforeLeavingRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  saveBeforeLeavingRef.current = async () => {
    const checked = form.validate();
    if (checked.hasErrors) { reportInvalid(checked.errors); return false; }
    try {
      await saveMutation.mutateAsync({ ...createEditorSaveSnapshot(form.getValues()), title, silent: true });
      dirtyRef.current = false;
      return true;
    } catch { return false; }
  };
  useEffect(() => registerUnsavedGuard(() => dirtyRef.current, undefined, () => saveBeforeLeavingRef.current()), []);
  /** 取得元の本文との違い。いま打っている文字まで含めて比べる。 */
  const compareMutation = useMutation({
    mutationFn: async (kind: "edit" | "revision") => {
      const before = await source.sourceText("base");
      return kind === "revision"
        ? { before, after: await source.sourceText("current") }
        : { before, after: { version: before.version, text: comparableText(form.getValues().blocks) }, afterLabel: "いまの編集" };
    },
    onSuccess: setComparison,
    onError: (error) => notifications.show({ color: "red", title: "本文を比べられません", message: errorMessage(error) }),
  });

  // 一定時間さわらなければ下書きへ落とす。取り消しがあっても、閉じてしまえば
  // 戻れない ―― 書いたものが残る道を、押し忘れに頼らせない。
  const save = saveMutation.mutate;
  useEffect(() => {
    if (!autoSave || !dirty || !query.data || busy) return undefined;
    let timer = 0;
    const attempt = () => {
      const values = form.getValues();
      // 書きかけで整っていないうちは待つ。ただし**黙って**待たない ――
      // 空のブロックが1つあるだけで自動保存が止まるのに、画面はいつまでも
      // 「未保存」のままで、止まっていることが誰にも分からなかった。
      if (!blocksAreSavable(values)) {
        setAutoSaveBlocked(true);
        // 打鍵では描き直さないので、整ったかどうかは自分で見に行く。
        timer = window.setTimeout(attempt, 2_000);
        return;
      }
      setAutoSaveBlocked(false);
      save({ ...createEditorSaveSnapshot(values), title, silent: true });
    };
    // 続けて失敗しているときは間を空ける。押し直しは本文の上の知らせからできる。
    timer = window.setTimeout(attempt, failure ? 30_000 : 6_000);
    return () => window.clearTimeout(timer);
    // `saveMutation` そのものは毎描画で別物になる。丸ごと見張ると、関係のない
    // 再描画のたびに数え直しになって、いつまでも保存されない。
  }, [autoSave, busy, dirty, failure, form, query.data, save, title]);

  // 本文を打っている最中にこそ使うので、入力欄の中でも効かせる。
  useHotkeys([
    ["mod+F", (event) => {
      event.preventDefault();
      findPanel.open();
      window.requestAnimationFrame(() => { findFieldRef.current?.focus(); findFieldRef.current?.select(); });
    }],
    ["mod+S", (event) => { event.preventDefault(); if (!busy) submitDraft(); }],
  ], []);
  useHotkeys([
    // 入力欄の中では効かせない（Mantine が既定で input/textarea を外す）。
    // 文字の打ち消しは入力欄自身の取り消しに任せ、ここではブロックの
    // 出入りと並べ替えを戻す。
    ["mod+Z", (event) => { event.preventDefault(); undo(); }],
    ["mod+shift+Z", (event) => { event.preventDefault(); redo(); }],
    ["mod+Y", (event) => { event.preventDefault(); redo(); }],
  ]);
  /**
   * `remount` は、中身を丸ごと差し替えたときに使う。
   *
   * 入力欄は非制御なので、同じ行が同じ id のまま値だけ変わっても、画面の
   * 文字は書き換わらない。取り消しと一括置換はまさにそれをやるので、
   * **世代の番号**を進めて行を作り直させる。並べ替えや削除では進めない
   * ―― 打鍵の途中で行が作り直されると、入力中の欄から焦点が外れる。
   *
   * 行の id そのものは振り直さない。id は行の身元で、取り消しの前後で
   * 同じ行だと分かるのはこれだけ。振り直していたころは、一度取り消すと
   * 身元が切れ、やり直したときにそのあいだに書いた文字が消えていた。
   */
  const applyBlocks = useCallback((nextBlocks: EditorBlockValue[], remount = false) => {
    const before = form.getValues().blocks;
    const wrong = new Set(Object.keys(form.errors).map((path) => before[Number(path.split(".")[1])]?.clientId));
    form.setFieldValue("blocks", nextBlocks);
    // 誤りは何番目かで覚えている。ブロックが動くと別の段落の誤りとして出るので、消してから
    // 同じ段落を新しい番号で見直す。直っていない印まで消さない。
    form.clearErrors();
    nextBlocks.forEach((block, index) => { if (wrong.has(block.clientId)) form.validateField(`blocks.${index}.text`); });
    setBlocks(nextBlocks);
    if (remount) setGeneration((value) => value + 1);
    setDirty(JSON.stringify({ blocks: nextBlocks }) !== savedFingerprintRef.current || titleRef.current !== savedTitleRef.current);
  }, [form]);
  /** いまの中身を控える。文字の打鍵は入力欄自身の取り消しに任せ、ここでは
   *  ブロックの出入りと並べ替えだけを憶える。消えた段落が戻せればよい。 */
  const snapshotBlocks = useCallback(() => form.getValues().blocks.map((block) => ({ ...block })), [form]);
  const replaceBlocks = useCallback((nextBlocks: EditorBlockValue[], textual = false) => {
    // `textual` は「文字そのものを書き換えた操作」の印。取り消したときに
    // いまの文字を残すのか、控えた文字へ戻すのかが、ここで分かれる。
    historyRef.current.push({ blocks: snapshotBlocks(), textual });
    // 際限なく貯めない。深いところまで戻れることより、重くならないこと。
    if (historyRef.current.length > 120) historyRef.current.shift();
    futureRef.current = [];
    setHistoryDepth({ undo: historyRef.current.length, redo: 0 });
    applyBlocks(nextBlocks, textual);
  }, [applyBlocks, snapshotBlocks]);

  /**
   * 全文の置き換え。長い作品の誤字を直す手立てが、これまでは目視しかなかった。
   *
   * 探すのは文字を持つブロックだけ。URL やキャプションまで巻き込むと、
   * 「本文の誤字を直したらリンクが壊れた」が起こる。
   */
  // 数えるのは `blocks` ではなく、いま form が持っている値。`blocks` は打鍵では
  // 更新しない（毎打鍵で一覧全体が描き直されるため）ので、**さっき打った語を
  // 探すと 0 件になり、「すべて置換」も押せないまま**だった。
  findingRef.current = findOpened && Boolean(findTerm);
  const hits = findOpened ? findHits(form.getValues().blocks, findTerm) : [];
  const hitIndex = Math.min(findIndex, Math.max(0, hits.length - 1));
  const hit = hits[hitIndex];
  /** 一致した所を画面に入れる。仮想化で行がまだ無いことがあるので、描かれるまで数コマ待つ。 */
  const showHit = useCallback((index: number, list: typeof hits) => {
    const target = list[index];
    if (!target) return;
    setFindIndex(index);
    setActiveBlock(target.clientId);
    syncLeaderRef.current = "editor";
    editorVirtualizer.scrollToIndex(target.index, { align: "center" });
    let tries = 12;
    const settle = () => {
      const viewport = editorScrollRef.current;
      const mark = viewport?.querySelector(`[data-editor-block-id="${CSS.escape(target.clientId)}"] mark[data-current]`);
      if (viewport && mark) {
        const area = viewport.getBoundingClientRect();
        const rect = mark.getBoundingClientRect();
        if (rect.top < area.top + 24 || rect.bottom > area.bottom - 24) viewport.scrollTop += rect.top - area.top - area.height / 3;
      } else if (tries-- > 0) window.requestAnimationFrame(settle);
    };
    window.requestAnimationFrame(settle);
    if (syncScroll) alignMatchingBlock("preview", target.clientId);
  }, [alignMatchingBlock, editorVirtualizer, syncScroll]);
  const stepHit = (delta: 1 | -1) => { if (hits.length) showHit((hitIndex + delta + hits.length) % hits.length, hits); };
  const changeFindTerm = (next: string) => {
    setFindTerm(next);
    const list = findHits(form.getValues().blocks, next);
    // いま見ているブロックから先の一致へ。先頭へ飛ばすと、読んでいた所を見失う。
    const from = form.getValues().blocks.findIndex((block) => block.clientId === activeBlock);
    const nearest = list.findIndex((item) => item.index >= from);
    if (list.length) showHit(Math.max(0, nearest), list); else setFindIndex(0);
  };
  const replaceHit = () => {
    if (!hit) return;
    const nextBlocks = form.getValues().blocks.map((block) => {
      if (block.clientId !== hit.clientId) return block;
      const text = String(block.text ?? "");
      return { ...block, text: text.slice(0, hit.at) + replaceTerm + text.slice(hit.at + findTerm.length) };
    });
    replaceBlocks(nextBlocks, true);
    const list = findHits(nextBlocks, findTerm);
    if (!list.length) { setFindIndex(0); return; }
    // 置き換えた文字の中に探す語が残っても、同じ所を繰り返さず次へ進む。
    const next = list.findIndex((item) => item.index > hit.index || (item.index === hit.index && item.at >= hit.at + replaceTerm.length));
    showHit(next < 0 ? 0 : next, list);
  };
  const replaceAll = useCallback(() => {
    if (!findTerm) return;
    const current = form.getValues().blocks;
    const nextBlocks = current.map((block) => {
      if (!isTextBlock(block)) return block;
      const text = String(block.text ?? "");
      if (!text.includes(findTerm)) return block;
      return { ...block, text: text.split(findTerm).join(replaceTerm) };
    });
    const changed = nextBlocks.filter((block, index) => block !== current[index]).length;
    if (!changed) return;
    replaceBlocks(nextBlocks, true);
    notifications.show({ color: "piep", message: `${changed}個のブロックで置き換えました（元に戻すで取り消せます）` });
  }, [findTerm, form, replaceBlocks, replaceTerm]);
  /**
   * 控えた並びへ戻しつつ、そのあとに書いた文章は残す。
   *
   * 控えは「ブロックを消した／動かした」時点のものなので、そのまま戻すと
   * **それ以降に打った文字までまとめて消えていた**。段落を1つ戻したいだけの
   * 人が、書いたばかりの一段落を失う。行が同じもの（clientId が同じ）なら、
   * 中身はいまの値を採る。丸ごと入れ替えた取り消し（一括置換）は行に新しい
   * id を振ってあるので、ここでは一致せず、狙いどおり文章ごと戻る。
   */
  const mergeLiveText = useCallback((entry: HistoryEntry) => {
    // 一括置換のように**文字そのものを書き換えた**操作は、控えた文字へ戻す。
    // それ以外は並びだけを戻し、文字はいまのものを残す。
    if (entry.textual) return entry.blocks;
    const live = new Map(form.getValues().blocks.map((block) => [block.clientId, block]));
    return entry.blocks.map((block) => {
      const current = live.get(block.clientId);
      return current ? { ...block, text: current.text, assetId: current.assetId, attrsJson: current.attrsJson } : block;
    });
  }, [form]);
  const undo = useCallback(() => {
    const previous = historyRef.current.pop();
    if (!previous) return;
    futureRef.current.push({ blocks: snapshotBlocks(), textual: previous.textual });
    applyBlocks(mergeLiveText(previous), true);
    setHistoryDepth({ undo: historyRef.current.length, redo: futureRef.current.length });
  }, [applyBlocks, mergeLiveText, snapshotBlocks]);
  const redo = useCallback(() => {
    const next = futureRef.current.pop();
    if (!next) return;
    historyRef.current.push({ blocks: snapshotBlocks(), textual: next.textual });
    applyBlocks(mergeLiveText(next), true);
    setHistoryDepth({ undo: historyRef.current.length, redo: futureRef.current.length });
  }, [applyBlocks, mergeLiveText, snapshotBlocks]);
  /**
   * AI の校正。候補を挙げてもらうだけで、本文は押したものだけ変わる。
   *
   * 当てるときは、そのときの本文で場所を一つに決め直す。候補が出たあとに
   * 書き換えた箇所や、同じ文字列が二度出るようになった箇所は当てない。
   */
  const proofreadAssist = useAssist("editor_proofread");
  const { items: proofreadItems, progress: proofreadProgress, running: proofreadRunning, error: proofreadError, start: startProofreadRun, resume: resumeProofread, cancel: cancelProofread, mark: markProofread } = useProofread();
  const startProofread = useCallback((scope: "active" | "all") => {
    const engine = proofreadAssist.engine;
    if (!engine) return;
    const current = form.getValues().blocks;
    const batches = buildProofreadBatches(scope === "active" ? current.filter((block) => block.clientId === activeBlock) : current);
    if (!batches.length) {
      notifications.show({ color: "piep", message: "校正できる文章がありません" });
      return;
    }
    proofreadPanel.open();
    void startProofreadRun(engine, batches);
  }, [activeBlock, form, proofreadAssist.engine, proofreadPanel, startProofreadRun]);
  const applyProofread = useCallback((items: ProofreadItem[]) => {
    const wanted = new Map<string, ProofreadItem[]>();
    for (const item of items) wanted.set(item.segmentId, [...(wanted.get(item.segmentId) ?? []), item]);
    const applied = new Set<string>();
    const stale = new Set<string>();
    const current = form.getValues().blocks;
    const nextBlocks = current.map((block) => {
      const fixes = wanted.get(block.clientId);
      if (!fixes) return block;
      let text = String(block.text ?? "");
      for (const fix of fixes) {
        const next = replaceOnce(text, fix.before, fix.after);
        if (next === null) stale.add(fix.key);
        else { text = next; applied.add(fix.key); }
      }
      return text === block.text ? block : { ...block, text };
    });
    // 消えたブロックへの候補も、当てられないものとして印を付ける。
    for (const item of items) if (!applied.has(item.key) && !current.some((block) => block.clientId === item.segmentId)) stale.add(item.key);
    if (applied.size) replaceBlocks(nextBlocks, true);
    markProofread(applied, "applied");
    markProofread(stale, "stale");
    if (stale.size) notifications.show({ color: "yellow", message: `${stale.size}件は本文が変わっていたため直しませんでした` });
  }, [form, markProofread, replaceBlocks]);
  const jumpToBlock = useCallback((clientId: string) => {
    const index = form.getValues().blocks.findIndex((block) => block.clientId === clientId);
    if (index < 0) return;
    syncLeaderRef.current = "editor";
    editorVirtualizer.scrollToIndex(index, { align: "center" });
    setActiveBlock(clientId);
  }, [editorVirtualizer, form]);
  const proofreadBlockNumber = useCallback((clientId: string) => {
    const index = form.getValues().blocks.findIndex((block) => block.clientId === clientId);
    return index < 0 ? null : index + 1;
  }, [form]);
  const proofreadUnavailable = !proofreadAssist.engine
    ? "設定の「AI機能」で接続先を設定し、「本文の校正」を有効にしてください"
    : !proofreadAssist.body ? "本文を送る許可が要ります（設定の「AI機能」）" : undefined;
  const activeTextBlock = blocks.find((block) => block.clientId === activeBlock && isTextBlock(block));
  // 数え方は送る側と同じ文字の数。
  const proofreadChars = form.getValues().blocks.reduce((sum, block) => isTextBlock(block) ? sum + Array.from(String(block.text ?? "")).length : sum, 0);
  const openProofreadItems = proofreadItems.filter((item) => item.status === "open").length;
  const assistItems: AssistLauncherItem[] = [
    { id: "proofread-active", label: "選んでいるブロックを校正", description: "このブロックの誤字・脱字の候補を挙げます", enabled: !proofreadUnavailable && Boolean(activeTextBlock) && !proofreadRunning, unavailableReason: proofreadUnavailable ?? (proofreadRunning ? "校正の途中です" : "文章・見出し・引用のブロックを選んでください"), onSelect: () => startProofread("active") },
    { id: "proofread-all", label: "本文全体を校正", description: `${formatNumber(proofreadChars)}字を約${Math.max(1, Math.ceil(proofreadChars / PROOFREAD_BATCH_CHARS))}回に分けて読みます。先に出た候補から直せます`, enabled: !proofreadUnavailable && proofreadChars > 0 && !proofreadRunning, unavailableReason: proofreadUnavailable ?? (proofreadRunning ? "校正の途中です" : "校正できる文章がありません"), onSelect: () => startProofread("all") },
    ...(proofreadItems.length || proofreadRunning ? [{ id: "proofread-show", label: "校正の結果を開く", description: proofreadRunning ? "読んでいる途中の結果も見られます" : "直していない候補が残っています", enabled: true, badge: `${openProofreadItems}件`, onSelect: proofreadPanel.open }] : []),
  ];
  // 画面に一つの作品なので、入口はアプリのヘッダーの星に束ねる（AI 補助の方針）。
  const assistInHeader = usePageAssist(`editor-assist-${id}`, "編集で使えるAI機能", assistItems, nativeActions);

  const insertBlock = useCallback((blockType: EditorBlockType, index = blocks.length) => {
    const nextBlocks = [...form.getValues().blocks];
    const added = makeBlock(blockType);
    nextBlocks.splice(index, 0, added);
    replaceBlocks(nextBlocks);
    // 足したらそのまま書ける。行が描かれるまで数コマ待つ。先にほかの所を触ったら、そこから奪わない。
    const touched = new AbortController();
    for (const type of ["pointerdown", "keydown"]) window.addEventListener(type, () => touched.abort(), { capture: true, signal: touched.signal });
    setActiveBlock(added.clientId);
    syncLeaderRef.current = "editor";
    let tries = 20;
    const focus = () => {
      if (touched.signal.aborted) return;
      const block = editorScrollRef.current?.querySelector(`[data-editor-block-id="${CSS.escape(added.clientId)}"]`);
      if (!block && tries === 14) editorVirtualizer.scrollToIndex(index, { align: "center" });
      const field = block?.querySelector<HTMLElement>("textarea, input:not([type='hidden'])");
      if (field && document.activeElement !== field) field.focus();
      if (tries-- > 0) window.requestAnimationFrame(focus);
      else touched.abort();
    };
    window.requestAnimationFrame(focus);
  }, [blocks.length, editorVirtualizer, form, replaceBlocks]);
  const moveBlock = useCallback((index: number, direction: -1 | 1) => {
    const nextBlocks = [...form.getValues().blocks];
    const target = index + direction;
    if (!nextBlocks[index] || target < 0 || target >= nextBlocks.length) return;
    [nextBlocks[index], nextBlocks[target]] = [nextBlocks[target], nextBlocks[index]];
    replaceBlocks(nextBlocks);
  }, [form, replaceBlocks]);
  /** 掴んで落とす並べ替え。上下ボタンだけだったころは、300 番目のブロックを
   *  先頭へ動かすのに 299 回押す必要があった。掴む取っ手は前から描いてあり、
   *  掴めないことだけが本当だった。 */
  const moveBlockTo = useCallback((from: number, to: number) => {
    const nextBlocks = [...form.getValues().blocks];
    if (from === to || !nextBlocks[from] || to < 0 || to > nextBlocks.length - 1) return;
    const [moved] = nextBlocks.splice(from, 1);
    nextBlocks.splice(to, 0, moved);
    replaceBlocks(nextBlocks);
  }, [form, replaceBlocks]);
  const removeBlock = useCallback((index: number) => {
    replaceBlocks(form.getValues().blocks.filter((_, blockIndex) => blockIndex !== index));
  }, [form, replaceBlocks]);
  const updateBlock = useCallback((index: number, patch: Partial<EditorBlockValue>) => {
    previewRef.current?.updateBlock(index, patch);
    statsRef.current?.refresh();
  }, []);
  /** PC の画像を一枚選んで、この作品の画像に加える。選ばなければ null。 */
  const pickAsset = useCallback(async (): Promise<number | null> => {
    if (!nativeActions) { notifications.show({ color: "piep", message: "画像の追加はデスクトップアプリで利用できます" }); return null; }
    const doc = query.data;
    if (!doc) return null;
    try {
      const path = await openSingleDialog({ title: "画像を追加", filters: [{ name: "画像", extensions: ["png", "jpg", "jpeg", "webp", "gif", "avif"] }] });
      if (!path) return null;
      const asset = await source.importImage(doc, path);
      queryClient.setQueryData(["editor-document", id], { ...doc, assets: [...doc.assets, asset] });
      // 画像は作品に属する。エディタの手元だけ増やすと、作品詳細のアセット欄と
      // タブの件数が古いままになる。
      queryClient.invalidateQueries({ queryKey: ["work-assets", id] });
      queryClient.invalidateQueries({ queryKey: ["reader-metadata", id] });
      return asset.id;
    } catch (error) { notifications.show({ color: "red", title: "画像を追加できません", message: errorMessage(error) }); return null; }
  }, [id, query.data, queryClient, nativeActions, source]);
  const addAsset = useCallback(async (index: number) => {
    const assetId = await pickAsset();
    if (assetId === null) return;
    const nextBlocks = [...form.getValues().blocks];
    nextBlocks.splice(index, 0, { ...makeBlock("image"), assetId });
    replaceBlocks(nextBlocks);
  }, [form, pickAsset, replaceBlocks]);
  if (query.isLoading) return <div className="page"><LoadingState label="エディタを準備しています" /></div>;
  if (query.error || !query.data) return <div className="page"><ErrorState error={query.error ?? "作品がありません"} retry={() => query.refetch()} /></div>;
  const doc = query.data;
  const assets = doc.assets;
  const allowPageBreak = doc.work.source === "pixiv";
  // 編集が載っている土台の版と、いま手元にある版。ずれていれば知らせる。
  const editBase = doc.draftRevision?.baseVersion ?? doc.activeRevision?.baseVersion ?? null;
  const staleBase = editBase !== null && editBase < doc.work.currentVersion ? editBase : null;
  const virtualItems = editorVirtualizer.getVirtualItems();
  const renderedEditorItems = virtualItems.length ? virtualItems : blocks.slice(0, 8).map((block, index) => ({ index, key: block.clientId, start: blocks.slice(0, index).reduce((sum, item) => sum + estimateEditorBlockSize(item.blockType), 0) }));
  const virtualHeight = editorVirtualizer.getTotalSize() || blocks.reduce((sum, block) => sum + estimateEditorBlockSize(block.blockType), 0);
  // 詳細画面の 2 枚目を積まず、編集画面を開いた元の詳細画面へ戻る。積むと、ヘッダーの
  // 戻るボタンがいま閉じた編集画面を指したままになった。
  // 訊くのはルータのガードに任せる。ここでも訊いていたとき、破棄を選んだ直後に
  // まだ dirty のまま navigate へ入るので、同じ問いがもう一枚開いていた。
  // 未保存の登録（177行）は既定スコープで navigate も見ているため、この一行で
  // 確認は変わらず出る。テンプレート編集の画面も同じ作りになっている。
  const goBack = () => returnTo(source.workPath);
  const hasDraft = Boolean(doc.draftRevision) || draftSavedHere;
  const activeIndex = blocks.findIndex((block) => block.clientId === activeBlock);
  const liveBlocks = form.getValues().blocks;
  const confirmDiscard = () => modals.openConfirmModal({
    title: "下書きを破棄しますか？",
    children: <Text size="sm">保存されている書きかけを消して、{doc.activeRevision ? "反映済みの編集版" : "取り込んだままの本文"}に戻します。</Text>,
    confirmProps: DANGER_CONFIRM,
    labels: { confirm: "破棄する", cancel: "キャンセル" },
    onConfirm: () => resetMutation.mutate("discard"),
  });
  const confirmRestart = () => modals.openConfirmModal({
    title: `第${doc.work.currentVersion}版の本文から編集し直しますか？`,
    children: <Text size="sm">{hasDraft || dirty ? "いまの下書きは消えます。" : ""}{doc.activeRevision ? "反映済みの編集版は、新しい編集を反映するまでそのまま使われます。" : ""}</Text>,
    confirmProps: hasDraft || dirty ? DANGER_CONFIRM : undefined,
    labels: { confirm: "編集し直す", cancel: "キャンセル" },
    onConfirm: () => resetMutation.mutate("restart"),
  });
  return (
    <div className="editor-page">
      <header className="editor-toolbar">
        <Tooltip label="作品の詳細へ戻る"><ActionIcon variant="subtle" color="gray" aria-label="作品の詳細へ戻る" onClick={goBack}><Icons.back size={IconSize.nav} /></ActionIcon></Tooltip>
        <TextInput size="sm" variant="unstyled" className="editor-toolbar__title" aria-label="この作品のタイトル" value={title} placeholder="タイトル" onChange={(event) => { const nextTitle = event.currentTarget.value; titleRef.current = nextTitle; setTitle(nextTitle); setDirty(nextTitle !== savedTitleRef.current || JSON.stringify(form.getValues()) !== savedFingerprintRef.current); }} />
        <div className="editor-toolbar__state" role="status">
          {failure?.action === "draft"
            ? <Text size="xs" c="red">保存できていません</Text>
            : autoSaveBlocked && dirty
              ? <Tooltip multiline w={280} label="空のブロックや、整っていないURLがあるあいだは自動保存を止めています。書き終えるか、そのブロックを削除してください。"><Text size="xs" c="red">自動保存を停止中</Text></Tooltip>
              : dirty
                ? <Text size="xs" c="dimmed">未保存</Text>
                : savedAt && <Text size="xs" c="dimmed">{formatClock(savedAt)}に保存</Text>}
        </div>
        <EditStateBadge draft={hasDraft} active={Boolean(doc.activeRevision)} />
        <Group gap={2} wrap="nowrap" className="editor-toolbar__tools">
          {!assistInHeader && <AssistLauncher label="編集で使えるAI機能" size="md" items={assistItems} />}
          <Tooltip label="元に戻す (Ctrl+Z)"><ActionIcon variant="subtle" color="gray" aria-label="元に戻す" disabled={historyDepth.undo === 0} onClick={undo}><Icons.undo size={IconSize.nav} /></ActionIcon></Tooltip>
          <Tooltip label="やり直す (Ctrl+Shift+Z)"><ActionIcon variant="subtle" color="gray" aria-label="やり直す" disabled={historyDepth.redo === 0} onClick={redo}><Icons.redo size={IconSize.nav} /></ActionIcon></Tooltip>
          <Tooltip label="本文を検索・置換 (Ctrl+F)"><ActionIcon variant="subtle" color={findOpened ? "piep" : "gray"} aria-label="本文を検索・置換" aria-pressed={findOpened} onClick={findPanel.toggle}><Icons.search size={IconSize.nav} /></ActionIcon></Tooltip>
          <Menu position="bottom-end" withinPortal>
            <Menu.Target><Tooltip label="その他の操作"><ActionIcon variant="subtle" color="gray" aria-label="その他の操作" loading={resetMutation.isPending || compareMutation.isPending}><Icons.more size={IconSize.nav} /></ActionIcon></Tooltip></Menu.Target>
            <Menu.Dropdown>
              <Menu.Item leftSection={<Icons.read size={IconSize.menu} />} onClick={() => navigate(`/reader/${idFromRoute}`)}>読書画面で開く</Menu.Item>
              <Menu.Item leftSection={<Icons.versionHistory size={IconSize.menu} />} onClick={() => compareMutation.mutate("edit")}>元の本文と比べる</Menu.Item>
              <Menu.Item leftSection={<Icons.insertImage size={IconSize.menu} />} onClick={() => addAsset(activeIndex < 0 ? blocks.length : activeIndex + 1)}>画像ファイルを追加</Menu.Item>
              {doc.draftRevision && <><Menu.Divider /><Menu.Item color="red" leftSection={<Icons.delete size={IconSize.menu} />} disabled={busy} onClick={confirmDiscard}>下書きを破棄</Menu.Item></>}
            </Menu.Dropdown>
          </Menu>
        </Group>
        {/* 二つのボタンの違いが画面のどこにも書かれておらず、下書きを保存した
            のに読書画面が変わらない、が起きても理由が分からなかった。 */}
        <Tooltip label="編集画面の中にだけ残します。読書画面とEPUBは変わりません (Ctrl+S)"><Button size="xs" variant="default" loading={saveMutation.isPending} disabled={publishMutation.isPending || resetMutation.isPending || !dirty} onClick={submitDraft}>下書きを保存</Button></Tooltip>
        {/* 何も変えていないのに反映すると、取り込んだ本文と同じ中身の
            「編集版」ができ、作品にローカル編集の印だけが付いていた。 */}
        <Tooltip label={!dirty && !hasDraft ? "反映する変更がありません" : "保存して、読書画面とEPUBで使う本文をこの内容に切り替えます"}><Box component="span"><Button size="xs" loading={publishMutation.isPending} disabled={saveMutation.isPending || resetMutation.isPending || (!dirty && !hasDraft)} onClick={submitPublish}>反映</Button></Box></Tooltip>
      </header>

      <div className="editor-layout">
        <section className="editor-pane editor-source-pane" aria-label="本文の編集">
          <div className="editor-pane__head">
            <Text size="sm" fw={700}>本文</Text>
            <EditorStats ref={statsRef} blocks={() => form.getValues().blocks} pages={allowPageBreak} />
            <Tooltip label="手を止めてしばらくすると、下書きに保存します"><Switch className="editor-pane__end" size="sm" labelPosition="left" label="自動保存" checked={autoSave} onChange={(event) => setAutoSave(event.currentTarget.checked)} /></Tooltip>
          </div>
          <div className="editor-source-pane__notices">
            {/* 長い作品の誤字を直す手立てが、これまでは目視しかなかった。 */}
            {findOpened && <EditorFind fieldRef={findFieldRef} term={findTerm} replacement={replaceTerm} current={hits.length ? hitIndex + 1 : 0} total={hits.length} onTerm={changeFindTerm} onReplacement={setReplaceTerm} onStep={stepHit} onReplace={replaceHit} onReplaceAll={replaceAll} onClose={findPanel.close} />}
            {failure && <EditorNotice kind="error" title={failure.action === "draft" ? "下書きを保存できません" : "編集版を反映できません"} message={failure.message} actions={<Button size="xs" variant="default" loading={busy} onClick={failure.action === "draft" ? submitDraft : submitPublish}>再試行</Button>} />}
            {/* 取り込み直したのに、編集は古い版の上に載ったまま ―― これを誰も
                知らせていなかった。反映中の編集版は読書画面と EPUB と一覧の題まで
                上書きするので、新しい本文が黙って隠れる。 */}
            {staleBase !== null && <EditorNotice
              kind="warning"
              title="取り込み直した本文があります"
              message={`この編集は第${staleBase}版の本文をもとにしています。${doc.activeRevision ? "反映中の編集版が覆っているため、読書画面とEPUBには古い本文が出ます。" : "新しい本文は、まだこの編集に入っていません。"}`}
              actions={<>
                <Button size="xs" variant="default" loading={compareMutation.isPending} onClick={() => compareMutation.mutate("revision")}>差分を見る</Button>
                <Button size="xs" variant="default" disabled={busy} onClick={confirmRestart}>{`第${doc.work.currentVersion}版から編集し直す`}</Button>
              </>}
            />}
          </div>
          <ScrollArea className="editor-main" viewportRef={editorScrollRef} type="scroll" scrollbarSize={8}>
            <form onSubmit={(event) => { event.preventDefault(); submitDraft(); }} className="editor-document">
              <BlockInsertMenu label="先頭にブロックを追加" allowPageBreak={allowPageBreak} onInsert={(type) => insertBlock(type, 0)} onImage={() => addAsset(0)} />
              {blocks.length ? <Box className="editor-virtual-list" style={{ height: virtualHeight }}>
                {renderedEditorItems.map((item) => {
                  const block = blocks[item.index];
                  if (!block) return null;
                  const marked = findingRef.current && isTextBlock(block);
                  // 世代を鍵に混ぜる。取り消しや一括置換のあとだけ番号が進み、
                  // 行が作り直されて、非制御の入力欄が新しい値を読み直す。
                  return <Box key={`${block.clientId}#${generation}`} ref={editorVirtualizer.measureElement} data-index={item.index} className="editor-virtual-row" style={{ transform: `translateY(${item.start}px)` }}>
                    <EditorBlock index={item.index} block={block} assets={assets} total={blocks.length} form={form} active={activeBlock === block.clientId} allowPageBreak={allowPageBreak} dragging={dragFrom === item.index} dropTarget={dragFrom !== null && dragOver === item.index && dragOver !== dragFrom} markTerm={marked ? findTerm : undefined} markText={marked ? String(liveBlocks[item.index]?.text ?? "") : undefined} markCurrent={hit?.clientId === block.clientId ? hit.occurrence : -1} onActivate={activateBlock} onInsert={insertBlock} onImage={addAsset} onPickImage={pickAsset} onMove={moveBlock} onRemove={removeBlock} onUpdate={updateBlock} onDragBegin={setDragFrom} onDragEnter={setDragOver} onDragFinish={() => { if (dragFrom !== null && dragOver !== null) moveBlockTo(dragFrom, dragOver); setDragFrom(null); setDragOver(null); }} />
                  </Box>;
                })}
              </Box> : <Alert color="gray" mt="sm">本文ブロックがありません。上のボタンから追加してください。</Alert>}
            </form>
          </ScrollArea>
        </section>

        {proofreadOpened
          ? <ProofreadPanel onClose={proofreadPanel.close} items={proofreadItems} progress={proofreadProgress} running={proofreadRunning} error={proofreadError} blockNumber={proofreadBlockNumber} onApply={applyProofread} onDismiss={(item) => markProofread(new Set([item.key]), "dismissed")} onJump={jumpToBlock} onCancel={cancelProofread} onResume={() => { void resumeProofread(); }} />
          : <EditorPreviewPane ref={previewRef} viewportRef={previewScrollRef} blocks={blocks} liveBlocks={() => form.getValues().blocks} assets={assets} activeBlock={activeBlock} seriesTitle={doc.work.seriesTitle} title={title} authorName={doc.work.authorName} onActivate={activateBlock} syncScroll={syncScroll} onSyncScroll={setSyncScroll} />}
      </div>
      {comparison && <><ReturnFocus /><RevisionDiffModal opened onClose={() => setComparison(null)} beforeVersion={comparison.before.version} afterVersion={comparison.after.version} beforeText={comparison.before.text} afterText={comparison.after.text} afterLabel={comparison.afterLabel} /></>}
    </div>
  );
}

/**
 * 読書画面とEPUBに、いまどの本文が出ているか。
 *
 * 「下書き保存」と「反映」の違いが画面のどこにも書かれておらず、保存した
 * のに読書画面が変わらない、が起きても理由が分からなかった。
 */
function EditStateBadge({ draft, active }: { draft: boolean; active: boolean }) {
  if (draft) return <Tooltip multiline w={280} label={`下書きは編集画面の中だけのものです。「反映」を押すと、読書画面とEPUBがこの内容になります。${active ? "いまは前に反映した編集版が出ています。" : "いまは取り込んだままの本文が出ています。"}`}><Badge size="xs" color="yellow" variant="light">下書き・未反映</Badge></Tooltip>;
  if (active) return <Tooltip multiline w={280} label="読書画面とEPUBには、反映した編集版が出ています。取り込んだ本文は作品の詳細の履歴から比べられます。"><Badge size="xs" color="piep" variant="light">反映済みの編集版</Badge></Tooltip>;
  return <Tooltip multiline w={280} label="まだ反映していません。読書画面とEPUBには取り込んだままの本文が出ています。"><Badge size="xs" color="gray" variant="light">取り込んだ本文</Badge></Tooltip>;
}

/** 本文の量。画面全体は打鍵では描き直さないので、ここだけ少し遅れて数え直す。 */
const EditorStats = forwardRef<StatsHandle, { blocks: () => EditorBlockValue[]; pages: boolean }>(function EditorStats({ blocks, pages }, ref) {
  const [, setTick] = useState(0);
  const timerRef = useRef(0);
  useEffect(() => () => window.clearTimeout(timerRef.current), []);
  useImperativeHandle(ref, () => ({
    refresh() {
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setTick((value) => value + 1), 200);
    },
  }), []);
  const live = blocks();
  const count = (type: EditorBlockType) => live.filter((block) => block.blockType === type).length;
  const text = [
    `${formatNumber(live.reduce((sum, block) => sum + (isTextBlock(block) ? Array.from(String(block.text ?? "")).length : 0), 0))}字`,
    `${formatNumber(live.length)}ブロック`,
    ...(pages ? [`${count("pageBreak") + 1}ページ`] : []),
    `画像${count("image")}`,
  ].join("・");
  return <Text size="xs" c="dimmed" className="editor-pane__stats" title={text}>{text}</Text>;
});

const EditorPreviewPane = forwardRef<PreviewHandle, {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  blocks: EditorBlockValue[];
  assets: AssetEntry[];
  activeBlock: string | null;
  /** いま打っている文字まで含む中身。校正から戻って描き直すときに使う。 */
  liveBlocks: () => EditorBlockValue[];
  seriesTitle?: string | null;
  title: string;
  authorName: string;
  onActivate: (clientId: string, origin: "editor" | "preview") => void;
  syncScroll: boolean;
  onSyncScroll: (value: boolean) => void;
}>(function EditorPreviewPane({ viewportRef, blocks, liveBlocks, assets, activeBlock, seriesTitle, title, authorName, onActivate, syncScroll, onSyncScroll }, ref) {
  const liveBlocksRef = useRef(liveBlocks);
  liveBlocksRef.current = liveBlocks;
  const [previewBlocks, setPreviewBlocks] = useState(() => liveBlocks());
  const pendingRef = useRef(new Map<number, Partial<EditorBlockValue>>());
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    pendingRef.current.clear();
    setPreviewBlocks(liveBlocksRef.current());
  }, [blocks]);
  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current); }, []);
  useImperativeHandle(ref, () => ({
    updateBlock(index, patch) {
      pendingRef.current.set(index, { ...pendingRef.current.get(index), ...patch });
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        const pending = new Map(pendingRef.current);
        pendingRef.current.clear();
        setPreviewBlocks((current) => current.map((block, blockIndex) => pending.has(blockIndex) ? { ...block, ...pending.get(blockIndex) } : block));
      }, 110);
    },
  }), []);

  const assetMap = useMemo(() => new Map(assets.map((asset) => [asset.id, asset])), [assets]);
  // 本文に置いた画像の縦横を、開いたときに先に測っておく。スクロールして
  // 初めて読み込むと、その場で行が伸びて一覧が跳ねる。
  const [, setMeasuredImages] = useState(0);
  const imageSources = useMemo(() => [...new Set(previewBlocks.flatMap((block) => {
    if (block.blockType !== "image" || !block.assetId) return [];
    const asset = assetMap.get(block.assetId);
    const src = asset ? editorAssetUrl(asset) : null;
    return src ? [src] : [];
  }))], [assetMap, previewBlocks]);
  useEffect(() => {
    const pending = imageSources.filter((src) => !imageSizes.has(src));
    if (!pending.length) return undefined;
    let alive = true;
    const loaders = pending.map((src) => {
      // `Image` は Mantine の部品と名前がぶつかるので、窓のものを明示して使う。
      const image = new window.Image();
      image.decoding = "async";
      image.onload = () => {
        if (!image.naturalWidth || !image.naturalHeight) return;
        imageSizes.set(src, { width: image.naturalWidth, height: image.naturalHeight });
        if (alive) setMeasuredImages((value) => value + 1);
      };
      image.src = src;
      return image;
    });
    return () => {
      alive = false;
      for (const image of loaders) image.onload = null;
    };
  }, [imageSources]);
  const imageSrcAt = (index: number) => {
    const block = previewBlocks[index];
    const asset = block?.blockType === "image" && block.assetId ? assetMap.get(block.assetId) : undefined;
    return asset ? editorAssetUrl(asset) : null;
  };
  const contentWidth = previewContentWidth(viewportRef.current?.clientWidth ?? 620);
  // 改ページは前から数えないと番号が出せない。仮想化すると前のブロックは
  // 描かれていないので、番号だけ先に通しで用意しておく。
  const pageNumbers = useMemo(() => {
    let page = 1;
    return previewBlocks.map((block) => {
      if (block.blockType === "pageBreak") page += 1;
      return page;
    });
  }, [previewBlocks]);
  // 編集側だけを仮想化していたので、仮想化が要るほど長い作品では
  // プレビューが同じだけ重かった。両側とも窓の分しか描かない。
  const previewVirtualizer = useVirtualizer({
    count: previewBlocks.length,
    getScrollElement: () => viewportRef.current,
    getItemKey: (index) => previewBlocks[index]?.clientId ?? index,
    estimateSize: (index) => estimatePreviewBlockSize(previewBlocks[index]?.blockType, imageSrcAt(index), contentWidth),
    initialRect: { width: 620, height: 800 },
    overscan: 8,
  });
  const previewItems = previewVirtualizer.getVirtualItems();
  const renderedPreviewItems = previewItems.length
    ? previewItems
    : previewBlocks.slice(0, 12).map((block, index) => ({ index, key: block.clientId, start: previewBlocks.slice(0, index).reduce((sum, item, itemIndex) => sum + estimatePreviewBlockSize(item.blockType, imageSrcAt(itemIndex), contentWidth), 0) }));
  const previewHeight = previewVirtualizer.getTotalSize() || previewBlocks.reduce((sum, block, index) => sum + estimatePreviewBlockSize(block.blockType, imageSrcAt(index), contentWidth), 0);

  return <section className="editor-pane editor-preview-pane" aria-label="本文プレビュー">
    <div className="editor-pane__head">
      <Text size="sm" fw={700}>プレビュー</Text>
      <Tooltip label="スクロールと選んだブロックを、編集とプレビューでそろえます"><Switch className="editor-pane__end" size="sm" labelPosition="left" label="編集と位置を合わせる" checked={syncScroll} onChange={(event) => onSyncScroll(event.currentTarget.checked)} /></Tooltip>
    </div>
    <ScrollArea className="editor-preview-scroll" viewportRef={viewportRef} type="scroll" scrollbarSize={8}>
      <article className="editor-preview-document">
        <Text className="editor-preview-series" size="xs" c="dimmed">{seriesTitle}</Text>
        <Text component="h1" className="editor-preview-title">{title}</Text>
        <Text size="sm" c="dimmed" mb="xl">{authorName}</Text>
        {!previewBlocks.length ? <Text c="dimmed" ta="center" py="xl">ブロックを追加するとここに表示されます。</Text> : <div className="editor-preview-virtual-list" style={{ height: previewHeight }}>
          {renderedPreviewItems.map((item) => {
            const block = previewBlocks[item.index];
            if (!block) return null;
            return <div key={block.clientId} ref={previewVirtualizer.measureElement} data-index={item.index} className="editor-preview-virtual-row" style={{ transform: `translateY(${item.start}px)` }}>
              <PreviewBlock block={block} asset={block.assetId ? assetMap.get(block.assetId) : undefined} pageNumber={pageNumbers[item.index] ?? 1} active={activeBlock === block.clientId} onActivate={onActivate} />
            </div>;
          })}
        </div>}
      </article>
    </ScrollArea>
  </section>;
});

const PreviewBlock = memo(function PreviewBlock({ block, asset, pageNumber, active, onActivate }: { block: EditorBlockValue; asset?: AssetEntry; pageNumber: number; active: boolean; onActivate: (clientId: string, origin: "editor" | "preview") => void }) {
  let content: React.ReactNode;
  // 記法は開いて描く。読書画面ではルビやリンクになるものが、仕上がりを
  // 確かめる画面にだけ素の `[[rb:...]]` のまま並んでいた。
  if (block.blockType === "heading") content = <h2>{renderNotation(block.text ?? "")}</h2>;
  else if (block.blockType === "quote") content = <blockquote>{renderNotationLines(block.text)}</blockquote>;
  else if (block.blockType === "separator") content = <hr />;
  else if (block.blockType === "pageBreak") content = <div className="editor-preview-page-break"><span>{pageNumber}ページ</span></div>;
  else if (block.blockType === "image") content = <figure>{asset ? <PreviewImage src={editorAssetUrl(asset)} alt={block.text || asset.filename} /> : <Text c="dimmed">{missingImageRef(block.attrsJson) !== null ? "取得できなかった画像（手元の画像を選んでください）" : "画像を選択してください"}</Text>}{block.text && <figcaption>{block.text}</figcaption>}</figure>;
  else if (block.blockType === "link") content = <a className="editor-preview-link" href={isSafeDocumentLink(block.text ?? "") ? block.text ?? undefined : undefined} onClick={(event) => event.preventDefault()}><Icons.link size={IconSize.nav} /><span><strong>{linkLabel(block.attrsJson) || block.text || "URLを入力"}</strong><small>{block.text}</small></span></a>;
  else content = <p>{renderNotationLines(block.text)}</p>;
  return <div className="editor-preview-block" data-active={active || undefined} data-preview-block-id={block.clientId} onClick={() => onActivate(block.clientId, "preview")}>{content}</div>;
});

/**
 * 読み込む前から、収まる大きさの枠を取っておく画像。
 *
 * `loading="lazy"` は外した。仮想化で窓の分しか描いていないので遅らせる
 * 意味が無く、窓の手前で用意した行が高さ 0 のまま測られる原因になっていた。
 */
function PreviewImage({ src, alt }: { src: string | null; alt: string }) {
  const size = src ? imageSizes.get(src) : undefined;
  const style = size ? {
    width: `min(100%, ${size.width}px, calc(65vh * ${size.width / size.height}))`,
    height: "auto",
    aspectRatio: `${size.width} / ${size.height}`,
  } : undefined;
  return <img src={src ?? undefined} alt={alt} decoding="async" style={style} onLoad={(event) => {
    const image = event.currentTarget;
    if (src && image.naturalWidth && image.naturalHeight && !imageSizes.has(src)) imageSizes.set(src, { width: image.naturalWidth, height: image.naturalHeight });
  }} />;
}
