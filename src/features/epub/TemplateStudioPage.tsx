import { ReturnFocus } from "@/components/ReturnFocus";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActionIcon, Badge, Button, Menu, Modal, Select, Stack, Text, TextInput, UnstyledButton } from "@mantine/core";
import { useForm } from "@mantine/form";
import { useDebouncedValue, useHotkeys } from "@mantine/hooks";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAppNavigate, useAppSearchParams } from "@/app/router";
import { ActionRow } from "@/components/ActionRow";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { DANGER_CONFIRM } from "@/components/DangerButton";
import { MotionTabs as Tabs } from "@/components/MotionTabs";
import { PageHeader } from "@/components/PageHeader";
import { errorMessage } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { createEpubTemplate, deleteEpubTemplate, listEpubTemplates, previewEpubTemplate, renameEpubTemplate } from "@/services/epubApi";
import { getIpc } from "@/services/ipc";
import { shelfRouteWorkId } from "@/services/shelfApi";
import type { TemplateInfo } from "@/types/epub";
import { templateNameProblem } from "./exportSettings";
import { useTemplateEditing } from "./templateDraft";
import { CodeEditor, DataDictionary, StructureEditor, VisualEditor } from "./TemplateEditors";
import { TemplatePreviewPane } from "./TemplatePreviewPane";

const TEMPLATES_KEY = ["epub-templates"];

const templateLabel = (template: TemplateInfo) => template.settings.label || template.name;

export default function TemplateStudioPage() {
  const nativeActions = !getIpc().isPreview;
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const [params, setParams] = useAppSearchParams();
  /** 複製元。`null` なら作成の窓は閉じている。 */
  const [creatingFrom, setCreatingFrom] = useState<string | null>(null);
  const templates = useQuery({ queryKey: TEMPLATES_KEY, queryFn: listEpubTemplates });
  // 直せるのは自分のテンプレートだけなので、先に並べる。
  const list = useMemo(() => [...(templates.data ?? [])].sort((a, b) => Number(a.isBuiltin) - Number(b.isBuiltin)), [templates.data]);
  const selected = list.find((template) => template.name === params.get("template")) ?? list[0];
  const select = useCallback((name: string) => {
    const next = new URLSearchParams(params);
    next.set("template", name);
    setParams(next, { replace: true });
  }, [params, setParams]);

  // 読み直しても同じ作品で比べられるよう、見本の作品はアドレスにも残す。書きかけがある間に
  // アドレスを変えると離れる確認が出るので、見本の選択そのものは画面が持つ。
  const addressSample = shelfRouteWorkId(params.get("sample")?.trim() ?? "") || null;
  const [sampleId, setSampleId] = useState(addressSample);
  const [clean, setClean] = useState(true);
  useEffect(() => {
    if (!clean || sampleId === addressSample) return;
    const next = new URLSearchParams(params);
    if (sampleId === null) next.delete("sample");
    else next.set("sample", sampleId);
    setParams(next, { replace: true });
  }, [addressSample, clean, params, sampleId, setParams]);

  const reload = () => queryClient.invalidateQueries({ queryKey: TEMPLATES_KEY });
  const createMutation = useMutation({
    mutationFn: ({ name, base }: { name: string; base: string }) => createEpubTemplate(name, base),
    onSuccess: async (_, { name }) => {
      setCreatingFrom(null);
      await reload();
      select(name);
      notifications.show({ color: "green", message: `テンプレート「${name}」を作成しました` });
    },
    onError: (error) => notifications.show({ color: "red", title: "テンプレートを作成できません", message: errorMessage(error) }),
  });

  return (
    <div className="page template-studio">
      <PageHeader
        title="テンプレートスタジオ"
        actions={<>
          <Button variant="default" leftSection={<Icons.epub size={IconSize.menu} />} onClick={() => navigate("/epub")}>EPUBキュー</Button>
          <Button variant="default" leftSection={<Icons.add size={IconSize.menu} />} disabled={!nativeActions || !list.length} onClick={() => setCreatingFrom(selected?.name ?? "default")}>テンプレートを作成</Button>
        </>}
      />
      {templates.isLoading ? (
        <LoadingState label="テンプレートを読み込んでいます" />
      ) : templates.error ? (
        <ErrorState error={templates.error} retry={() => templates.refetch()} />
      ) : !selected ? (
        <EmptyState icon={Icons.epubTemplate} title="テンプレートがありません" description="標準のテンプレートも見つかりません。読み込み直すと、標準の3つを用意し直します。" action={<Button variant="default" leftSection={<Icons.retry size={IconSize.menu} />} onClick={() => templates.refetch()}>読み込み直す</Button>} />
      ) : (
        <div className="template-layout">
          <nav className="template-list" aria-label="テンプレート">
            {list.map((template) => (
              <UnstyledButton key={template.name} className="template-list__item" aria-current={template.name === selected.name || undefined} onClick={() => { if (template.name !== selected.name) select(template.name); }}>
                <span className="template-list__name"><b>{templateLabel(template)}</b>{template.isBuiltin && <Badge size="xs" variant="light" color="gray">標準</Badge>}</span>
                <span className="template-list__note">{template.settings.description || template.name}</span>
                {template.settings.appliesTo.length > 0 && <span className="template-list__sources">{template.settings.appliesTo.map((source) => <ProviderMark key={source} provider={source} compact />)}</span>}
              </UnstyledButton>
            ))}
          </nav>
          <TemplateWorkspace
            key={selected.name}
            template={selected}
            names={list.map((template) => template.name)}
            nativeActions={nativeActions}
            sampleId={sampleId}
            onSampleChange={setSampleId}
            onCleanChange={setClean}
            onDuplicate={() => setCreatingFrom(selected.name)}
            onRenamed={async (name) => { await reload(); select(name); }}
            onDeleted={reload}
          />
        </div>
      )}
      {creatingFrom !== null && <ReturnFocus />}
      {creatingFrom !== null && (
        <NewTemplateModal
          base={creatingFrom}
          onClose={() => setCreatingFrom(null)}
          templates={list}
          pending={createMutation.isPending}
          onCreate={(name, base) => createMutation.mutate({ name, base })}
        />
      )}
    </div>
  );
}

const nameProblem = (names: string[]) => (name: string) =>
  templateNameProblem(name) ?? (names.some((item) => item.toLowerCase() === name.toLowerCase()) ? "同じ名前のテンプレートがあります" : null);

function RenameForm({ current, names, onSubmit }: { current: string; names: string[]; onSubmit: (next: string) => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const form = useForm({ initialValues: { name: current }, validateInputOnChange: true, validate: { name: nameProblem(names.filter((name) => name !== current)) } });
  return (
    <form onSubmit={form.onSubmit(async ({ name }) => { setPending(true); try { await onSubmit(name); } finally { setPending(false); } })}>
      <Stack>
        <TextInput label="名前" description="テンプレートを入れるフォルダーの名前です。一覧に出る名前は「構成」の表示名で変えます" data-autofocus {...form.getInputProps("name")} />
        <ActionRow><Button variant="default" disabled={pending} onClick={() => modals.closeAll()}>キャンセル</Button><Button type="submit" loading={pending} disabled={form.values.name === current || !form.isValid()}>変更</Button></ActionRow>
      </Stack>
    </form>
  );
}

function NewTemplateModal({ base, onClose, templates, pending, onCreate }: {
  base: string;
  onClose: () => void;
  templates: TemplateInfo[];
  pending: boolean;
  onCreate: (name: string, base: string) => void;
}) {
  const form = useForm({
    initialValues: { name: "", base },
    validate: { name: nameProblem(templates.map((template) => template.name)) },
  });
  return (
    <Modal opened onClose={onClose} title="テンプレートを作成">
      <form onSubmit={form.onSubmit((values) => onCreate(values.name, values.base))}>
        <Stack>
          <TextInput label="名前" description="テンプレートを入れるフォルダーの名前です。英数字で付けます" placeholder="my-template" data-autofocus {...form.getInputProps("name")} />
          <Select label="複製元" description="構成と見た目を引き継ぎます" allowDeselect={false} data={templates.map((template) => ({ value: template.name, label: `${templateLabel(template)}${template.isBuiltin ? "（標準）" : ""}` }))} {...form.getInputProps("base")} />
          <ActionRow><Button variant="default" disabled={pending} onClick={onClose}>キャンセル</Button><Button type="submit" loading={pending}>作成</Button></ActionRow>
        </Stack>
      </form>
    </Modal>
  );
}

function TemplateWorkspace({ template, names, nativeActions, sampleId, onSampleChange, onCleanChange, onDuplicate, onRenamed, onDeleted }: {
  template: TemplateInfo;
  names: string[];
  nativeActions: boolean;
  sampleId: string | null;
  onSampleChange: (id: string | null) => void;
  onCleanChange: (clean: boolean) => void;
  onDuplicate: () => void;
  onRenamed: (name: string) => Promise<void>;
  onDeleted: () => Promise<void>;
}) {
  const [tab, setTab] = useState<string | null>("structure");
  const editing = useTemplateEditing(template, template.isBuiltin || !nativeActions);
  const { dirty, saving, draft, save, discard } = editing;
  useEffect(() => {
    onCleanChange(!dirty && !saving);
    return () => onCleanChange(true);
  }, [dirty, onCleanChange, saving]);

  // 打つたびに本を組み直さず、手が止まったところで見本へ反映する。
  const [settledDraft] = useDebouncedValue(draft, 400);
  const shownDraft = draft ? settledDraft : null;
  const preview = useQuery({
    queryKey: ["epub-template-preview", template.name, sampleId, null, shownDraft],
    queryFn: () => previewEpubTemplate(template.name, sampleId, { draft: shownDraft }),
    staleTime: 5_000,
    // 書き間違いは直すまで同じ答えになる。間を空けて試し直しても遅くなるだけ。
    retry: false,
    // 直している間、前の見本を出したままにする。
    placeholderData: keepPreviousData,
  });
  const problems = (filename: string) => {
    if (preview.error && editing.files[filename] !== undefined) return errorMessage(preview.error);
    const issue = preview.data?.issues.find((item) => item.location === filename);
    return issue ? issue.message : null;
  };

  const label = templateLabel(template);
  // 欄の中でも効かせる（編集画面と同じ）。
  useHotkeys([["mod+S", (event) => { event.preventDefault(); if (dirty && !saving) void save(); }]], []);
  const askDiscard = () => modals.openConfirmModal({
    title: "変更を破棄しますか？",
    children: <Text size="sm">「{label}」を、最後に保存した状態に戻します。書いた変更は元に戻せません。</Text>,
    labels: { confirm: "変更を破棄", cancel: "編集を続ける" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: discard,
  });
  const rename = () => modals.open({
    title: "名前を変更",
    children: <RenameForm current={template.name} names={names} onSubmit={async (next) => {
      try {
        await renameEpubTemplate(template.name, next);
        modals.closeAll();
        await onRenamed(next);
      } catch (error) {
        notifications.show({ color: "red", title: "名前を変更できません", message: errorMessage(error) });
      }
    }} />,
  });
  const remove = () => modals.openConfirmModal({
    title: "テンプレートを削除しますか？",
    children: <Text size="sm">「{label}」を削除します。元に戻せません。書き出したEPUBはそのままです。</Text>,
    confirmProps: DANGER_CONFIRM,
    labels: { confirm: "削除", cancel: "キャンセル" },
    onConfirm: async () => {
      try {
        await deleteEpubTemplate(template.name);
        discard();
        await onDeleted();
        notifications.show({ color: "green", message: "テンプレートを削除しました" });
      } catch (error) {
        notifications.show({ color: "red", title: "テンプレートを削除できません", message: errorMessage(error) });
      }
    },
  });

  return (
    <div className="template-main">
      <div className="template-main__head">
        <h2>{label}</h2>
        <Text size="sm" c="dimmed" className="template-main__note" role="status">
          {template.isBuiltin ? "標準のため編集できません。複製すると編集できます" : !nativeActions ? "ブラウザプレビューでは保存できません" : dirty ? "未保存の変更があります" : `${template.fileCount}ファイル`}
        </Text>
        <div className="template-main__actions">
          {template.isBuiltin ? (
            <Button leftSection={<Icons.epubDuplicate size={IconSize.menu} />} disabled={!nativeActions} onClick={onDuplicate}>複製して編集</Button>
          ) : (
            <>
              <Button variant="default" disabled={!dirty || saving} onClick={askDiscard}>変更を破棄</Button>
              <Button disabled={!dirty} loading={saving} onClick={() => { void save(); }}>保存</Button>
              <Menu position="bottom-end">
                <Menu.Target><ActionIcon variant="default" size={36} aria-label="その他" disabled={!nativeActions}><Icons.more size={IconSize.action} /></ActionIcon></Menu.Target>
                <Menu.Dropdown>
                  {dirty && <Menu.Label>名前の変更と複製は、保存した後にできます</Menu.Label>}
                  <Menu.Item leftSection={<Icons.edit size={IconSize.menu} />} disabled={dirty || saving} onClick={rename}>名前を変更</Menu.Item>
                  <Menu.Item leftSection={<Icons.epubDuplicate size={IconSize.menu} />} disabled={dirty || saving} onClick={onDuplicate}>複製</Menu.Item>
                  <Menu.Divider />
                  <Menu.Item color="red" leftSection={<Icons.delete size={IconSize.menu} />} disabled={saving} onClick={remove}>削除</Menu.Item>
                </Menu.Dropdown>
              </Menu>
            </>
          )}
        </div>
      </div>
      <Tabs value={tab} onChange={setTab} keepMounted className="template-tabs">
        <Tabs.List>
          <Tabs.Tab value="structure">構成</Tabs.Tab>
          <Tabs.Tab value="visual">見た目</Tabs.Tab>
          <Tabs.Tab value="code">コード</Tabs.Tab>
          <Tabs.Tab value="data">差し込み項目</Tabs.Tab>
        </Tabs.List>
        <div className="template-work">
          <Tabs.Panel value="structure"><StructureEditor editing={editing} /></Tabs.Panel>
          <Tabs.Panel value="visual"><VisualEditor editing={editing} /></Tabs.Panel>
          <Tabs.Panel value="code"><CodeEditor editing={editing} problems={problems} /></Tabs.Panel>
          <Tabs.Panel value="data"><DataDictionary fields={preview.data?.fields ?? []} loading={preview.isLoading} /></Tabs.Panel>
          <TemplatePreviewPane preview={preview.data} loading={preview.isFetching} error={preview.error} sampleId={sampleId} onSampleChange={onSampleChange} onRefresh={() => preview.refetch()} />
        </div>
      </Tabs>
    </div>
  );
}
