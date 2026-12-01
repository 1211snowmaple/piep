import { getIpc } from "./ipc";
import { openSingleDialog } from "./dialogApi";
import type {
  TemplateFile,
  TemplateFileKind,
  TemplateInfo,
  TemplatePreview,
  TemplateSettings,
} from "@/types/epub";

/** 出力先を選ぶ。プレビューではファイルを書かず、見本の出力先で操作を試せる。 */
export function chooseEpubOutputDirectory(): Promise<string | null> {
  if (getIpc().isPreview) return Promise.resolve("C:/Users/preview/Documents/piep exports");
  return openSingleDialog({ directory: true, title: "EPUBの出力先" });
}

export function exportEpubBatch<T = void>(payload: Record<string, unknown>): Promise<T> {
  return getIpc().invoke<T>("export_epub_batch", payload);
}

/** 書き出しを途中でやめる。作りかけの 1 冊は書き切ってから止まる。 */
export function cancelEpubExport(operationId: string): Promise<void> {
  return getIpc().invoke<void>("cancel_epub_export", { operationId });
}

/** `skipMissing` lets a collection with deleted works still be exported, with
 *  those works left out, rather than the export refusing outright.
 *
 *  画像最適化と組み方も受け取る。渡す口が塞がっていたころは、シリーズを
 *  まとめた**いちばん大きな本だけ**が無圧縮・横書きで出ていた。 */
export function exportCollectionEpub(
  collectionId: string,
  templateName: string,
  outputDir: string,
  skipMissing = false,
  compressOptions: Record<string, unknown> | null = null,
  writingMode: "vertical" | "horizontal" | null = null,
  /** 棚のコレクション（ID は棚のもの、作品は棚から読む）。 */
  shelf = false,
): Promise<string> {
  return getIpc().invoke<string>("export_collection_epub", { collectionId, templateName, outputDir, compressOptions, skipMissing, writingMode, shelf });
}

export function listEpubTemplates(): Promise<TemplateInfo[]> {
  return getIpc().invoke<TemplateInfo[]>("list_epub_templates");
}

export function getTemplateFiles(templateName: string): Promise<TemplateFile[]> {
  return getIpc().invoke<TemplateFile[]>("get_template_files", { templateName });
}

export function listTemplateFileKinds(): Promise<TemplateFileKind[]> {
  return getIpc().invoke<TemplateFileKind[]>("list_template_file_kinds");
}

export function readTemplateFile(templateName: string, filename: string): Promise<string> {
  return getIpc().invoke<string>("read_template_file", { templateName, filename });
}

export function saveTemplateFile(templateName: string, filename: string, content: string): Promise<void> {
  return getIpc().invoke<void>("save_template_file", { templateName, filename, content });
}

/** Returns the restored contents so the editor can show them without a reload. */
export function resetTemplateFile(templateName: string, filename: string): Promise<string> {
  return getIpc().invoke<string>("reset_template_file", { templateName, filename });
}

export function createEpubTemplate(templateName: string, baseTemplate?: string): Promise<void> {
  return getIpc().invoke<void>("create_epub_template", { templateName, baseTemplate });
}

export function renameEpubTemplate(templateName: string, nextName: string): Promise<void> {
  return getIpc().invoke<void>("rename_epub_template", { templateName, nextName });
}

export function deleteEpubTemplate(templateName: string): Promise<void> {
  return getIpc().invoke<void>("delete_epub_template", { templateName });
}

export function saveTemplateSettings(templateName: string, settings: TemplateSettings): Promise<TemplateSettings> {
  return getIpc().invoke<TemplateSettings>("save_template_settings", { templateName, settings });
}

/** `workId` は棚の作品の ID。 */
export function previewEpubTemplate(templateName: string, workId: string | null): Promise<TemplatePreview> {
  return getIpc().invoke<TemplatePreview>("preview_epub_template", { templateName, workId });
}

