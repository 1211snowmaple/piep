import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { notifications } from "@mantine/notifications";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "@/lib/format";
import { registerUnsavedGuard } from "@/lib/unsavedGuard";
import { readTemplateFile, saveTemplateFile, saveTemplateSettings } from "@/services/epubApi";
import type { TemplateDraft, TemplateInfo, TemplateSettings } from "@/types/epub";

/** 組版の設定を書き込むファイル。 */
export const STYLE_FILE = "style.css.j2";

const fileKey = (template: string, filename: string) => ["template-file", template, filename];

/** 保存してあるファイルの中身。 */
export function useTemplateFile(template: string, filename: string | null) {
  return useQuery({
    queryKey: fileKey(template, filename ?? ""),
    queryFn: () => readTemplateFile(template, filename as string),
    enabled: Boolean(filename),
  });
}

function without(files: Record<string, string>, filename: string) {
  const { [filename]: _removed, ...rest } = files;
  return rest;
}

export interface TemplateEditing {
  template: TemplateInfo;
  readOnly: boolean;
  settings: TemplateSettings;
  updateSettings: (patch: Partial<TemplateSettings>) => void;
  /** 書きかけがあればその中身。 */
  files: Record<string, string>;
  /** `saved` と同じ中身へ戻したら、書きかけではなくなる。 */
  setFile: (filename: string, content: string, saved: string) => void;
  /** このファイルの書きかけを捨てる。 */
  dropFile: (filename: string) => void;
  dirty: boolean;
  saving: boolean;
  draft: TemplateDraft | null;
  save: () => Promise<boolean>;
  discard: () => void;
}

/**
 * 一つのテンプレートの書きかけ。
 *
 * 構成・見た目・コードは、同じファイルと設定を別の見方で直している。別々に覚えると、
 * 「見た目」を直してから「コード」を保存したときに片方の変更が消えるので、
 * 書きかけは一つにして、保存も破棄もまとめてする。
 */
export function useTemplateEditing(template: TemplateInfo, readOnly: boolean): TemplateEditing {
  const queryClient = useQueryClient();
  const [files, setFiles] = useState<Record<string, string>>({});
  const [changed, setChanged] = useState<TemplateSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const settings = changed ?? template.settings;
  const dirty = changed !== null || Object.keys(files).length > 0;
  const latest = useRef({ files, changed, saving });
  latest.current = { files, changed, saving };

  const base = template.settings;
  const updateSettings = useCallback((patch: Partial<TemplateSettings>) => {
    setChanged((current) => {
      const next = { ...(current ?? base), ...patch };
      return JSON.stringify(next) === JSON.stringify(base) ? null : next;
    });
  }, [base]);
  const setFile = useCallback((filename: string, content: string, saved: string) => {
    setFiles((current) => (content === saved ? without(current, filename) : { ...current, [filename]: content }));
  }, []);
  const dropFile = useCallback((filename: string) => setFiles((current) => without(current, filename)), []);
  const discard = useCallback(() => { setFiles({}); setChanged(null); }, []);

  const name = template.name;
  const save = useCallback(async (): Promise<boolean> => {
    if (latest.current.saving) return false;
    const { files: pending, changed: pendingSettings } = latest.current;
    setSaving(true);
    try {
      // 途中で失敗しても、書けた物まで「未保存」に戻さない。保存中に続けて打った分は残す。
      for (const [filename, content] of Object.entries(pending)) {
        await saveTemplateFile(name, filename, content);
        queryClient.setQueryData(fileKey(name, filename), content);
        setFiles((current) => (current[filename] === content ? without(current, filename) : current));
      }
      if (pendingSettings) {
        const saved = await saveTemplateSettings(name, pendingSettings);
        queryClient.setQueryData<TemplateInfo[]>(["epub-templates"], (list) => list?.map((item) => (item.name === name ? { ...item, settings: saved } : item)));
        setChanged((current) => (current === pendingSettings ? null : current));
      }
      notifications.show({ color: "green", message: "テンプレートを保存しました" });
      return true;
    } catch (error) {
      notifications.show({ color: "red", title: "テンプレートを保存できません", message: errorMessage(error) });
      return false;
    } finally {
      setSaving(false);
      void queryClient.invalidateQueries({ queryKey: ["template-files", name] });
      void queryClient.invalidateQueries({ queryKey: ["epub-template-preview"] });
    }
  }, [name, queryClient]);

  const blocked = useRef(false);
  blocked.current = dirty || saving;
  useEffect(() => registerUnsavedGuard(() => blocked.current, undefined, save), [save]);

  const draft = useMemo(() => (dirty ? { files, settings: changed } : null), [changed, dirty, files]);
  return { template, readOnly, settings, updateSettings, files, setFile, dropFile, dirty, saving, draft, save, discard };
}
