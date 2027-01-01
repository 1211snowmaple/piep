import { useMemo, useState, type ReactNode } from "react";
import { ActionIcon, Badge, Button, Checkbox, ColorInput, Group, SegmentedControl, Select, Slider, Switch, Text, Textarea, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ErrorState, LoadingState } from "@/components/AsyncState";
import { DANGER_CONFIRM } from "@/components/DangerButton";
import { errorMessage } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { getTemplateFiles, listTemplateFileKinds, resetTemplateFile } from "@/services/epubApi";
import type { DataField, InfoField } from "@/types/epub";
import { STYLE_FILE, useTemplateFile, type TemplateEditing } from "./templateDraft";
import { readVisualSettings, visualTemplateDefaults, writeVisualSettings, type VisualTemplateValues } from "./visualTemplate";

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="template-section">
      <h3>{title}{note && <small>{note}</small>}</h3>
      {children}
    </section>
  );
}

/** 名前を左、選ぶ物を右端に置く一行。 */
function Choice({ label, children }: { label: string; children: ReactNode }) {
  return <div className="template-choice"><Text size="sm" fw={500}>{label}</Text>{children}</div>;
}

function LabeledSlider({ label, value, unit = "", digits = 0, onChange, min, max, step, disabled }: { label: string; value: number; unit?: string; digits?: number; onChange: (value: number) => void; min: number; max: number; step?: number; disabled: boolean }) {
  return (
    <div>
      <div className="template-slider__label"><Text size="sm" fw={500}>{label}</Text><Text size="sm" c="dimmed">{value.toFixed(digits)}{unit}</Text></div>
      <Slider label={null} thumbLabel={label} value={value} onChange={onChange} min={min} max={max} step={step} disabled={disabled} />
    </div>
  );
}

// ============================================================
// 構成
// ============================================================

const PAGE_SWITCHES = [
  { key: "includeCoverPage", label: "表紙", note: "" },
  { key: "coverInReadingOrder", label: "表紙から読み始める", note: "オフにすると本文から始まり、表紙は目次から開けます" },
  { key: "includeInfoPage", label: "作品情報", note: "" },
  { key: "chapterToc", label: "章の目次", note: "" },
  { key: "includeNcx", label: "古い読書端末向けの目次", note: "一部の端末や送信サービスが使います。外す理由がなければ、入れたままにしてください" },
] as const;

const HEADINGS = [
  { key: "INFO_TITLE", label: "作品情報の見出し" },
  { key: "TOC_TITLE", label: "目次の見出し" },
  { key: "COVER_TITLE", label: "表紙の見出し" },
  { key: "BODY_MATTER_TITLE", label: "本文の見出し" },
];

/** 並べる項目が何なのか。見出しは書き換えられるので、元の名前を別に出す。 */
const INFO_FIELD_NAMES: Record<string, string> = {
  series: "シリーズ", title: "題", author: "作者", cover: "表紙", textLength: "文字数",
  description: "紹介文", tags: "タグ", datePublished: "公開日", dateModified: "更新日", source: "作品のURL",
  pageCount: "ページ数", imageCount: "画像の数", likeCount: "ブックマーク・いいね", commentCount: "コメント数",
  feeRequired: "支援プラン", adult: "年齢制限", account: "作者のID", attachments: "添付ファイル",
};

export function StructureEditor({ editing }: { editing: TemplateEditing }) {
  const { settings, updateSettings: update, readOnly } = editing;
  const updateField = (index: number, patch: Partial<InfoField>) =>
    update({ infoFields: settings.infoFields.map((field, position) => (position === index ? { ...field, ...patch } : field)) });
  const move = (index: number, delta: number) => {
    const next = [...settings.infoFields];
    [next[index], next[index + delta]] = [next[index + delta], next[index]];
    update({ infoFields: next });
  };
  return (
    <div className="template-form">
      <div className="template-pair">
        <TextInput label="表示名" value={settings.label} disabled={readOnly} onChange={(event) => update({ label: event.currentTarget.value })} />
        <TextInput label="説明" value={settings.description} disabled={readOnly} onChange={(event) => update({ description: event.currentTarget.value })} />
      </div>
      <Section title="自動で使う取得元" note="書き出しのテンプレートが「自動」の時に使います">
        <Group gap="xl">
          {([["pixiv", "pixivの小説"], ["fanbox", "FANBOXの投稿"]] as const).map(([source, label]) => (
            <Checkbox
              key={source}
              label={label}
              disabled={readOnly}
              checked={settings.appliesTo.includes(source)}
              onChange={(event) => update({ appliesTo: event.currentTarget.checked ? [...settings.appliesTo, source] : settings.appliesTo.filter((value) => value !== source) })}
            />
          ))}
        </Group>
      </Section>
      <Section title="本に入れるページ">
        <div className="template-panel">
          {PAGE_SWITCHES.map(({ key, label, note }) => (
            <Switch
              key={key}
              className="template-switch"
              labelPosition="left"
              label={label}
              description={note || undefined}
              disabled={readOnly || (key === "coverInReadingOrder" && !settings.includeCoverPage)}
              checked={settings[key]}
              onChange={(event) => update({ [key]: event.currentTarget.checked })}
            />
          ))}
        </div>
      </Section>
      <div className="template-pair">
        <Select label="ページの進む向き" inputWrapperOrder={["label", "input", "description", "error"]} description="縦書きにすると右から左になります" allowDeselect={false} data={[{ value: "ltr", label: "左から右" }, { value: "rtl", label: "右から左" }]} value={settings.pageProgression} disabled={readOnly} onChange={(value) => { if (value) update({ pageProgression: value as "ltr" | "rtl" }); }} />
        <TextInput label="言語" inputWrapperOrder={["label", "input", "description", "error"]} description="言語の記号（日本語は ja）" value={settings.language} disabled={readOnly} onChange={(event) => update({ language: event.currentTarget.value })} />
      </div>
      <Section title="作品情報に並べる項目" note="値の無い項目は、本に出ません">
        <div className="template-panel">
          {settings.infoFields.map((field, index) => {
            const name = INFO_FIELD_NAMES[field.key] ?? field.key;
            return (
              <div key={field.key} className="template-field">
                <Checkbox label={name} aria-label={`${name}を入れる`} disabled={readOnly} checked={field.enabled} onChange={(event) => updateField(index, { enabled: event.currentTarget.checked })} />
                <TextInput size="xs" aria-label={`${name}の見出し`} value={field.label} disabled={readOnly || !field.enabled} onChange={(event) => updateField(index, { label: event.currentTarget.value })} />
                <ActionIcon size={30} variant="subtle" color="gray" aria-label={`${name}を上へ`} disabled={readOnly || index === 0} onClick={() => move(index, -1)}><Icons.up size={IconSize.menu} /></ActionIcon>
                <ActionIcon size={30} variant="subtle" color="gray" aria-label={`${name}を下へ`} disabled={readOnly || index === settings.infoFields.length - 1} onClick={() => move(index, 1)}><Icons.down size={IconSize.menu} /></ActionIcon>
              </div>
            );
          })}
        </div>
      </Section>
      <Section title="見出しの文言">
        <div className="template-pair">
          {HEADINGS.map(({ key, label }) => (
            <TextInput key={key} label={label} value={settings.strings[key] ?? ""} disabled={readOnly} onChange={(event) => update({ strings: { ...settings.strings, [key]: event.currentTarget.value } })} />
          ))}
        </div>
      </Section>
    </div>
  );
}

// ============================================================
// 見た目
// ============================================================

const ALIGN = [{ value: "left", label: "左" }, { value: "center", label: "中央" }];

export function VisualEditor({ editing }: { editing: TemplateEditing }) {
  const { template, readOnly, files, setFile, updateSettings } = editing;
  const style = useTemplateFile(template.name, STYLE_FILE);
  const source = files[STYLE_FILE] ?? style.data;
  const values = useMemo(() => (source === undefined ? visualTemplateDefaults : readVisualSettings(source)), [source]);
  if (style.error) return <ErrorState error={style.error} retry={() => style.refetch()} />;
  if (source === undefined || style.data === undefined) return <LoadingState label="スタイルを読み込んでいます" />;
  const saved = style.data;
  const set = <K extends keyof VisualTemplateValues>(key: K, value: VisualTemplateValues[K]) => {
    const next = { ...values, [key]: value };
    // 元の設定へ戻したら、書き込みの形だけが違うファイルを「変更あり」にしない。
    const restored = JSON.stringify(next) === JSON.stringify(readVisualSettings(saved)) && writeVisualSettings(source, next) === writeVisualSettings(saved, next);
    setFile(STYLE_FILE, restored ? saved : writeVisualSettings(source, next), saved);
  };
  /**
   * 縦書きにしたら、ページの進む向きも右から左へ倒す。
   *
   * 二つは別のタブにある。片方だけを切り替えると、**縦書きなのに左からめくる本**が
   * できる ―― 読み手には理由の分からない壊れ方をする。
   */
  const setVertical = (vertical: boolean) => {
    set("verticalWriting", vertical);
    updateSettings({ pageProgression: vertical ? "rtl" : "ltr" });
  };
  const slider = (key: { [K in keyof VisualTemplateValues]: VisualTemplateValues[K] extends number ? K : never }[keyof VisualTemplateValues], label: string, min: number, max: number, step: number, unit = "", digits = 0) => (
    <LabeledSlider label={label} value={values[key]} unit={unit} digits={digits} min={min} max={max} step={step} disabled={readOnly} onChange={(value) => set(key, value)} />
  );
  const color = (key: "textColor" | "backgroundColor" | "accentColor" | "mutedColor", label: string) => (
    <ColorInput label={label} value={values[key]} disabled={readOnly} onChange={(value) => set(key, value)} />
  );
  return (
    <div className="template-form">
      <Section title="本文">
        <Choice label="書体"><SegmentedControl size="xs" aria-label="書体" disabled={readOnly} data={[{ value: "serif", label: "明朝体" }, { value: "sans", label: "ゴシック体" }]} value={values.fontFamily} onChange={(value) => set("fontFamily", value as VisualTemplateValues["fontFamily"])} /></Choice>
        <Choice label="文字の向き"><SegmentedControl size="xs" aria-label="文字の向き" disabled={readOnly} data={[{ value: "horizontal", label: "横書き" }, { value: "vertical", label: "縦書き" }]} value={values.verticalWriting ? "vertical" : "horizontal"} onChange={(value) => setVertical(value === "vertical")} /></Choice>
        <div className="template-pair template-pair--sliders">
          {slider("fontSize", "文字の大きさ", 10, 32, 1, "px")}
          {slider("lineHeight", "行間", 1.2, 2.6, 0.05, "", 2)}
          {slider("pagePadding", "ページの余白", 0, 64, 1, "px")}
          {slider("paragraphSpacing", "段落の間隔", 0, 2, 0.1, "em", 1)}
          {slider("textIndent", "行頭の字下げ", 0, 2, 0.5, "em", 1)}
          {slider("rubySize", "ルビの大きさ", 0.3, 0.8, 0.05, "em", 2)}
        </div>
        <Checkbox label="両端をそろえる" disabled={readOnly} checked={values.justify} onChange={(event) => set("justify", event.currentTarget.checked)} />
      </Section>
      <Section title="配色">
        <div className="template-pair">
          {color("textColor", "本文")}
          {color("backgroundColor", "背景")}
          {color("accentColor", "タグ・リンク")}
          {color("mutedColor", "補助の文字")}
        </div>
      </Section>
      <Section title="題と見出し">
        <Choice label="題の位置"><SegmentedControl size="xs" aria-label="題の位置" disabled={readOnly} data={ALIGN} value={values.titleAlign} onChange={(value) => set("titleAlign", value as "left" | "center")} /></Choice>
        <Choice label="章の見出しの位置"><SegmentedControl size="xs" aria-label="章の見出しの位置" disabled={readOnly} data={ALIGN} value={values.headingAlign} onChange={(value) => set("headingAlign", value as "left" | "center")} /></Choice>
        <div className="template-pair template-pair--sliders">
          {slider("titleSize", "題の大きさ", 1, 3, 0.1, "em", 1)}
          {slider("headingSize", "章の見出しの大きさ", 1, 2.4, 0.1, "em", 1)}
        </div>
        <Checkbox label="章の見出しに線を引く" disabled={readOnly} checked={values.headingRule} onChange={(event) => set("headingRule", event.currentTarget.checked)} />
      </Section>
      <Section title="表紙と挿絵">
        <div className="template-pair template-pair--sliders">
          {slider("coverWidth", "作品情報の表紙の幅", 20, 100, 1, "%")}
          {slider("coverRadius", "表紙の角の丸み", 0, 32, 1, "px")}
          {slider("illustrationWidth", "挿絵の幅", 30, 100, 1, "%")}
        </div>
      </Section>
      <Text size="xs" c="dimmed">ここでの設定は {STYLE_FILE} の末尾にまとめて書き込みます。それ以外の行には触れません。</Text>
    </div>
  );
}

// ============================================================
// コード
// ============================================================

/** `problem` は、いま開いているファイルについて見本作りで見つかった点。 */
export function CodeEditor({ editing, problems }: { editing: TemplateEditing; problems: (filename: string) => string | null }) {
  const { template, readOnly, files: drafts, setFile, dropFile, saving } = editing;
  const queryClient = useQueryClient();
  const [filename, setFilename] = useState<string | null>(null);
  const files = useQuery({ queryKey: ["template-files", template.name], queryFn: () => getTemplateFiles(template.name) });
  const kinds = useQuery({ queryKey: ["template-file-kinds"], queryFn: listTemplateFileKinds, staleTime: Infinity });
  const active = filename ?? files.data?.[0]?.filename ?? null;
  const file = useTemplateFile(template.name, active);
  const reset = useMutation({
    mutationFn: (target: string) => resetTemplateFile(template.name, target),
    onSuccess: (restored, target) => {
      queryClient.setQueryData(["template-file", template.name, target], restored);
      dropFile(target);
      void queryClient.invalidateQueries({ queryKey: ["template-files", template.name] });
      void queryClient.invalidateQueries({ queryKey: ["epub-template-preview"] });
      notifications.show({ color: "green", message: `${target} を初期設定に戻しました` });
    },
    onError: (error) => notifications.show({ color: "red", title: "初期設定に戻せません", message: errorMessage(error) }),
  });
  if (files.error) return <ErrorState error={files.error} retry={() => files.refetch()} />;
  if (!files.data || !active) return <LoadingState label="ファイルを読み込んでいます" />;
  const content = drafts[active] ?? file.data;
  const purpose = (name: string) => kinds.data?.find((kind) => kind.filename === name)?.purpose ?? "";
  const mark = (name: string) => (drafts[name] !== undefined ? "未保存" : files.data.find((entry) => entry.filename === name)?.customized ? "変更済" : null);
  const problem = problems(active);
  return (
    <div className="template-code">
      <div className="template-code__bar">
        <Select
          aria-label="ファイル"
          allowDeselect={false}
          data={files.data.map((entry) => entry.filename)}
          value={active}
          onChange={setFilename}
          rightSectionWidth={mark(active) ? 84 : undefined}
          rightSection={mark(active) ? <Badge size="xs" variant="light">{mark(active)}</Badge> : undefined}
          rightSectionPointerEvents="none"
          comboboxProps={{ width: 380, position: "bottom-start" }}
          renderOption={({ option }) => (
            <div className="template-code__option">
              <span>{option.value}<small>{purpose(option.value)}</small></span>
              {mark(option.value) && <Badge size="xs" variant="light">{mark(option.value)}</Badge>}
            </div>
          )}
        />
        <Button
          variant="default"
          disabled={readOnly || saving}
          loading={reset.isPending}
          onClick={() => modals.openConfirmModal({
            title: "ファイルを初期設定に戻しますか？",
            children: <Text size="sm">{active} に書いた内容は失われます。元に戻せません。</Text>,
            labels: { confirm: "初期設定に戻す", cancel: "キャンセル" },
            confirmProps: DANGER_CONFIRM,
            onConfirm: () => reset.mutate(active),
          })}
        >初期設定に戻す</Button>
      </div>
      {file.error ? <ErrorState error={file.error} retry={() => file.refetch()} /> : content === undefined ? <LoadingState label="ファイルを読み込んでいます" /> : (
        <Textarea
          className="template-code__text"
          value={content}
          readOnly={readOnly || reset.isPending}
          spellCheck={false}
          error={Boolean(problem)}
          aria-label={`${active}の内容`}
          onChange={(event) => { if (file.data !== undefined) setFile(active, event.currentTarget.value, file.data); }}
        />
      )}
      {/* 警告は欄の下。上に足すと、書いている行もプレビューも下がる。 */}
      {problem && (
        <div className="template-code__problem" role="alert">
          <Icons.error size={IconSize.action} />
          <div><b>このままでは、開けないEPUBになります</b><p>{problem}</p></div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// 差し込み項目
// ============================================================

/** 差し込む値のまとまり。 */
const DATA_GROUPS: Record<string, string> = { core: "作品", content: "本文と画像", stats: "数", provider: "取得元ごとの情報" };

async function copyExpression(path: string) {
  try {
    if (!navigator.clipboard) throw new Error("この環境ではクリップボードを利用できません");
    await navigator.clipboard.writeText(`{{ ${path} }}`);
    notifications.show({ message: `{{ ${path} }} をコピーしました` });
  } catch (error) {
    notifications.show({ color: "red", title: "式をコピーできません", message: errorMessage(error) });
  }
}

export function DataDictionary({ fields, loading }: { fields: DataField[]; loading: boolean }) {
  const [filter, setFilter] = useState("");
  const groups = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const matched = needle
      ? fields.filter((field) => field.path.toLowerCase().includes(needle) || field.label.toLowerCase().includes(needle))
      : fields;
    return matched.reduce<Record<string, DataField[]>>((acc, field) => {
      (acc[field.group] ??= []).push(field);
      return acc;
    }, {});
  }, [fields, filter]);
  if (loading) return <LoadingState label="項目を読み込んでいます" />;
  return (
    <div className="template-form">
      <TextInput aria-label="項目を検索" placeholder="項目を検索" leftSection={<Icons.search size={IconSize.menu} />} value={filter} onChange={(event) => setFilter(event.currentTarget.value)} />
      <Text size="xs" c="dimmed">「コード」に貼り付けると、作品ごとの値に置き換わります。値は、右で選んだ作品の物です。</Text>
      {Object.entries(groups).map(([group, entries]) => (
        <Section key={group} title={DATA_GROUPS[group] ?? group}>
          <div className="template-panel">
            {entries.map((field) => (
              <div key={field.path} className="template-data" data-empty={!field.available || undefined}>
                <b>{field.label}</b>
                <code>{field.path}</code>
                <Text size="xs" c="dimmed" className="line-clamp-1">{field.sample}</Text>
                <Tooltip label="式をコピー"><ActionIcon variant="subtle" color="gray" aria-label={`${field.path}をコピー`} onClick={() => { void copyExpression(field.path); }}><Icons.copy size={IconSize.menu} /></ActionIcon></Tooltip>
              </div>
            ))}
          </div>
        </Section>
      ))}
      {!Object.keys(groups).length && <Text size="sm" c="dimmed" ta="center" py="lg">一致する項目はありません</Text>}
    </div>
  );
}
