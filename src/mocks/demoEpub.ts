import type { ExportBatchResult, TemplatePreview } from "@/types/epub";
import { demoFileContent, demoFileKinds, demoFiles, demoPreview, demoTemplates } from "@/features/epub/templateStudioDemo";
import { getDemoWork } from "./demoData";

export { demoFileContent, demoFileKinds, demoFiles, demoTemplates };

const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function demoEpubPreview(id: string | null): TemplatePreview {
  if (id === null) return structuredClone(demoPreview);
  const work = getDemoWork(id);
  return {
    ...structuredClone(demoPreview),
    sampleTitle: work.title,
    sampleSource: work.source,
    sampleWorkId: work.id,
    info: demoPreview.info?.replace(/見本の作品 ― 雨と硝子/g, () => escapeHtml(work.title))
      .replace(/見本 作者/g, () => escapeHtml(work.authorName)) ?? null,
    fields: demoPreview.fields.map((field) => field.path === "core.name" ? { ...field, sample: work.title }
      : field.path === "core.author.name" ? { ...field, sample: work.authorName } : { ...field }),
  };
}

export function demoExportEpub(ids: string[], outputDir: string): ExportBatchResult {
  return {
    successCount: ids.length, failedCount: 0, failedIds: [], invalidIds: [],
    outputFiles: ids.map((id) => `${outputDir}/${getDemoWork(id).title}.epub`),
    invalidCount: 0, issues: [], canceled: false, skippedIds: [],
  };
}
