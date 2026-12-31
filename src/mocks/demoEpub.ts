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
    cover: work.coverUrl
      ? `<html><head><title>表紙</title></head><body class="cover-page" style="margin:0"><img src="${work.coverUrl}" alt="表紙" style="display:block;width:100%;height:100vh;object-fit:contain" /></body></html>`
      : null,
    info: demoPreview.info?.replace(/見本の作品 ― 雨と硝子/g, () => escapeHtml(work.title))
      .replace(/見本 作者/g, () => escapeHtml(work.authorName)) ?? null,
    fields: demoPreview.fields.map((field) => field.path === "core.name" ? { ...field, sample: work.title }
      : field.path === "core.author.name" ? { ...field, sample: work.authorName } : { ...field }),
  };
}

export function demoExportEpub(ids: string[], outputDir: string): ExportBatchResult {
  return {
    books: ids.map((id) => {
      const work = getDemoWork(id);
      return { workId: id, status: "published", path: `${outputDir}/${work.title}.epub`, fileSizeBytes: work.fileSizeBytes, error: null, issues: [] };
    }),
    canceled: false,
    skippedIds: [],
  };
}
