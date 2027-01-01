import type { QueryClient } from "@tanstack/react-query";
import {
  shelfEditPointer,
  shelfEditor,
  shelfEditorSourceBlocks,
  shelfImportEditImage,
  shelfSaveEditor,
  shelfWork,
  shelfFileUrl,
  type ShelfEditorMedia,
} from "@/services/shelfApi";
import { invalidateShelf } from "@/features/library/shelf";
import type { AssetEntry, WorkBlock, WorkBlockInput, WorkEditRevision } from "@/types/library";

/** 編集画面の画像。棚の画像は `shelfFile`（ファイルの識別子）で引く。 */
type EditorAsset = AssetEntry & { shelfFile?: string; imageSelection?: string };

/** 編集画面の画像の URL。ファイルの識別子から引く。 */
export function editorAssetUrl(asset: EditorAsset): string | null {
  return shelfFileUrl(asset.shelfFile);
}

/** 編集画面が使う作品の情報。 */
interface EditorWork {
  /** 読み手に見えている題（反映中の編集の題を含む）。 */
  title: string;
  source: string;
  currentVersion: number;
  seriesTitle?: string | null;
  authorName: string;
}

type EditorRevisionHead = Pick<WorkEditRevision, "title" | "baseVersion">;

export interface EditorDoc {
  work: EditorWork;
  assets: EditorAsset[];
  activeRevision: EditorRevisionHead | null;
  draftRevision: EditorRevisionHead | null;
  baseVersion: number;
  blocks: WorkBlock[];
}

interface SourceText { version: number; text: string }

/** 段を一行ずつの文にする。絵や区切りも、増減が分かるよう印で残す（履歴の比べ方と同じ印）。 */
export function comparableText(blocks: readonly { blockType: string; text?: string | null }[]): string {
  return blocks.map((block) => {
    if (block.blockType === "image") return "［画像］";
    if (block.blockType === "separator") return "［区切り］";
    if (block.blockType === "page_break" || block.blockType === "pageBreak") return "［改ページ］";
    return block.text ?? "";
  }).join("\n");
}

export interface EditorSource {
  /** 問い合わせの鍵。棚は UUID、プレビューの見本は短い文字列。 */
  key: string;
  ready: boolean;
  /** 作品の画面への道。 */
  workPath: string;
  load: () => Promise<EditorDoc>;
  saveDraft: (doc: EditorDoc, title: string | null, blocks: WorkBlockInput[]) => Promise<void>;
  /** 保存して反映する。 */
  publish: (doc: EditorDoc, title: string | null, blocks: WorkBlockInput[]) => Promise<void>;
  /** 下書きを捨て、開き直した中身を返す。 */
  discard: () => Promise<EditorDoc>;
  /** 書きかけの代わりに、取得元の今の版の本文から編集し直す。反映中の編集版は、反映するまで残る。 */
  restart: () => Promise<EditorDoc>;
  /** 比べるための取得元の本文。`base` は編集のもとにした版、`current` は今の版。 */
  sourceText: (which: "base" | "current") => Promise<SourceText>;
  importImage: (doc: EditorDoc, path: string) => Promise<EditorAsset>;
  /** 保存・反映の後に古くする問い合わせ。 */
  afterSave: (queryClient: QueryClient) => void;
  afterPublish: (queryClient: QueryClient) => void;
}

function shelfAsset(media: ShelfEditorMedia): EditorAsset {
  return {
    id: media.id,
    workId: 0,
    assetType: "illustration",
    filename: media.name,
    localPath: "",
    originalUrl: null,
    mimeType: media.mimeType,
    fileSizeBytes: 0,
    shelfFile: media.file,
    imageSelection: media.selection,
  };
}

/** 作品ごとの、最後に見た編集の土台と世代。画面を作り直しても（同じ作品なら）引き継ぐ。 */
const shelfEditStates = new Map<string, { base: string; generation: number }>();

/**
 * 棚の作品の編集。保存は今の世代を添えて送り、
 * 返ってきた世代を次の保存に使う（自動保存が開き直しを待たずに続けて書けるように）。
 */
export function shelfEditorSource(work: string): EditorSource {
  let state = shelfEditStates.get(work) ?? { base: "", generation: 0 };
  const remember = (next: typeof state) => {
    state = next;
    shelfEditStates.set(work, next);
  };
  const media = (doc: EditorDoc): ShelfEditorMedia[] => doc.assets
    .filter((asset) => asset.shelfFile)
    .map((asset) => ({
      id: asset.id,
      file: asset.shelfFile!,
      name: asset.filename,
      mimeType: asset.mimeType,
      selection: asset.imageSelection,
    }));
  const load = async (): Promise<EditorDoc> => {
    const [view, head] = await Promise.all([shelfEditor(work), shelfWork(work)]);
    remember({ base: view.base, generation: view.generation });
    const revision = (value: typeof view.active) => value && { title: value.title, baseVersion: value.baseVersion };
    return {
      work: {
        title: head.title,
        source: head.provider,
        currentVersion: head.version_number,
        seriesTitle: head.series_title,
        authorName: head.author_name,
      },
      assets: view.media.map(shelfAsset),
      activeRevision: revision(view.active),
      draftRevision: revision(view.draft),
      baseVersion: view.baseVersion,
      blocks: view.blocks,
    };
  };
  const save = async (doc: EditorDoc, title: string | null, blocks: WorkBlockInput[], publish: boolean) => {
    const result = await shelfSaveEditor(work, {
      base: state.base,
      expected: state.generation,
      title,
      blocks,
      media: media(doc),
      publish,
    });
    remember({ ...state, generation: result.generation });
  };
  const discard = async () => {
    await shelfEditPointer(work, state.generation, { kind: "discard" });
    return load();
  };
  return {
    key: work,
    ready: work !== "",
    workPath: `/works/${work}`,
    load,
    saveDraft: (doc, title, blocks) => save(doc, title, blocks, false),
    publish: (doc, title, blocks) => save(doc, title, blocks, true),
    discard,
    restart: async () => {
      const { active, draft } = await shelfEditor(work);
      // 反映中の版が無ければ、下書きを捨てるだけで今の版の本文に戻る。
      if (!active) return draft ? discard() : load();
      const fresh = await shelfEditorSourceBlocks(work, null);
      const result = await shelfSaveEditor(work, {
        base: fresh.base,
        expected: state.generation,
        title: null,
        blocks: fresh.blocks.map(({ blockType, text, assetId, attrsJson }) => ({ blockType, text, assetId, attrsJson })),
        media: fresh.media,
        publish: false,
      });
      remember({ base: fresh.base, generation: result.generation });
      return load();
    },
    sourceText: async (which) => {
      const view = await shelfEditorSourceBlocks(work, which === "base" ? state.base : null);
      return { version: view.baseVersion, text: comparableText(view.blocks) };
    },
    importImage: async (doc, path) => {
      const imported = await shelfImportEditImage(path);
      const id = doc.assets.reduce((max, asset) => Math.max(max, asset.id), 0) + 1;
      return shelfAsset({ ...imported, id });
    },
    afterSave: (queryClient) => {
      queryClient.invalidateQueries({ queryKey: ["editor-document", work] });
      queryClient.invalidateQueries({ queryKey: ["shelf-work", work] });
      // 作品の画面の「反映していない下書き」と履歴。
      queryClient.invalidateQueries({ queryKey: ["shelf-edit-history", work] });
    },
    afterPublish: (queryClient) => { void invalidateShelf(queryClient); },
  };
}
