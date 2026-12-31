import type { ReactNode } from "react";
import { Accordion, ActionIcon, Checkbox, NumberInput, SegmentedControl, Select, Slider, Text, TextInput } from "@mantine/core";
import type { UseFormReturnType } from "@mantine/form";
import { Icons, IconSize } from "@/lib/icons";
import type { TemplateInfo } from "@/types/epub";
import { AUTO_TEMPLATE, type EpubExportSettings } from "./exportSettings";

type ExportForm = UseFormReturnType<EpubExportSettings>;

/** 名前を左、選ぶ物を右端に置く一行。 */
function Choice({ label, children }: { label: string; children: ReactNode }) {
  return <div className="epub-choice"><Text size="sm" fw={500}>{label}</Text>{children}</div>;
}

export function ExportSettingsForm({ form, templates, templatesLoading, templatesFailed, onSelectOutput }: {
  form: ExportForm;
  templates: TemplateInfo[];
  templatesLoading: boolean;
  templatesFailed: boolean;
  onSelectOutput: () => void;
}) {
  const options = [
    { value: AUTO_TEMPLATE, label: "自動（取得元に合わせる）" },
    ...templates.map((item) => ({ value: item.name, label: `${item.settings.label || item.name}${item.isBuiltin ? "（標準）" : ""}` })),
  ];
  return (
    <div className="epub-settings">
      <Select label="テンプレート" data={options} allowDeselect={false} disabled={templatesLoading} {...form.getInputProps("templateName")} error={form.errors.templateName || (templatesFailed ? "テンプレートを読み込めません" : undefined)} />
      <Choice label="文字の向き">
        <SegmentedControl
          size="xs"
          aria-label="文字の向き"
          value={form.values.writingMode ?? "template"}
          onChange={(value) => form.setFieldValue("writingMode", value === "template" ? null : value as "vertical" | "horizontal")}
          data={[{ value: "template", label: "テンプレートに従う" }, { value: "vertical", label: "縦書き" }, { value: "horizontal", label: "横書き" }]}
        />
      </Choice>
      <Choice label="画像">
        <SegmentedControl
          size="xs"
          aria-label="画像"
          value={form.values.compression.enabled ? "reduce" : "original"}
          onChange={(value) => form.setFieldValue("compression.enabled", value === "reduce")}
          data={[{ value: "original", label: "元の画質" }, { value: "reduce", label: "縮小" }]}
        />
      </Choice>
      {form.values.compression.enabled && <ImageSettings form={form} />}
      {/* ボタンから入力欄までクリックが伝わると、フォルダーの選択が二度開く。 */}
      <TextInput
        label="保存先"
        placeholder="選んでください"
        readOnly
        className="epub-output"
        {...form.getInputProps("outputDir")}
        title={form.values.outputDir || undefined}
        rightSection={<ActionIcon variant="subtle" color="gray" aria-label="保存先を選ぶ" onClick={(event) => { event.stopPropagation(); onSelectOutput(); }}><Icons.openFolder size={IconSize.action} /></ActionIcon>}
        onClick={onSelectOutput}
      />
    </div>
  );
}

const FORMATS = [
  { value: "jpeg", label: "JPEGの詳しい設定", Panel: JpegSettings },
  { value: "png", label: "PNGの詳しい設定", Panel: PngSettings },
  { value: "webp", label: "WebPの詳しい設定", Panel: WebpSettings },
];

/** 縮小するときの設定。形式を決めたら、その形式の設定だけを出す。 */
function ImageSettings({ form }: { form: ExportForm }) {
  const format = form.values.compression.outputFormat;
  return (
    <div className="epub-image-settings">
      <div className="epub-pair">
        <NumberInput label="最大の幅" hideControls suffix=" px" min={320} max={8000} {...form.getInputProps("compression.maxWidth")} />
        <NumberInput label="最大の高さ" hideControls suffix=" px" min={320} max={8000} {...form.getInputProps("compression.maxHeight")} />
      </div>
      <Select label="形式" allowDeselect={false} data={[{ value: "auto", label: "自動（元の形式のまま）" }, { value: "jpeg", label: "JPEG" }, { value: "png", label: "PNG" }, { value: "webp", label: "WebP" }]} value={format ?? "auto"} onChange={(value) => form.setFieldValue("compression.outputFormat", value === "auto" ? null : value)} />
      <Accordion variant="separated" multiple chevronPosition="right" className="epub-formats">
        {FORMATS.filter(({ value }) => !format || value === format).map(({ value, label, Panel }) => (
          <Accordion.Item key={value} value={value}>
            <Accordion.Control>{label}</Accordion.Control>
            <Accordion.Panel><div className="epub-format"><Panel form={form} /></div></Accordion.Panel>
          </Accordion.Item>
        ))}
      </Accordion>
    </div>
  );
}

function JpegSettings({ form }: { form: ExportForm }) {
  const { compression } = form.values;
  return (
    <>
      <LabeledSlider label="画質" value={compression.jpegQuality} onChange={(value) => form.setFieldValue("compression.jpegQuality", value)} min={40} max={100} />
      <Select label="色の細かさ" allowDeselect={false} data={[{ value: "4:2:0", label: "標準（4:2:0）" }, { value: "4:2:2", label: "細かい（4:2:2）" }, { value: "4:4:4", label: "間引かない（4:4:4）" }]} {...form.getInputProps("compression.jpegChromaSubsampling")} />
      <Checkbox label="段階的に表示できる形式で保存" {...form.getInputProps("compression.jpegProgressive", { type: "checkbox" })} />
      <Checkbox label="輪郭のにじみを抑える" {...form.getInputProps("compression.jpegDeringing", { type: "checkbox" })} />
      <Checkbox label="時間をかけて画質を最適化" {...form.getInputProps("compression.jpegAutoOptimize", { type: "checkbox" })} />
    </>
  );
}

function PngSettings({ form }: { form: ExportForm }) {
  return (
    <>
      <div>
        <Text size="sm" fw={500} mb={4}>圧縮</Text>
        <SegmentedControl fullWidth size="xs" aria-label="PNGの圧縮" data={[{ value: "1", label: "速い" }, { value: "2", label: "標準" }, { value: "4", label: "小さい" }]} {...form.getInputProps("compression.pngCompression")} />
      </div>
      <Checkbox label="不要な情報を削除" {...form.getInputProps("compression.pngStrip", { type: "checkbox" })} />
      <Checkbox label="色の深さを最適化" {...form.getInputProps("compression.pngBitDepthReduction", { type: "checkbox" })} />
      <Checkbox label="使っている色だけを記録" {...form.getInputProps("compression.pngPaletteReduction", { type: "checkbox" })} />
    </>
  );
}

function WebpSettings({ form }: { form: ExportForm }) {
  const { compression } = form.values;
  return (
    <>
      <LabeledSlider label="画質" value={compression.webpQuality} onChange={(value) => form.setFieldValue("compression.webpQuality", value)} min={30} max={100} />
      <LabeledSlider label="圧縮にかける手間" value={compression.webpMethod} onChange={(value) => form.setFieldValue("compression.webpMethod", value)} min={0} max={6} />
      <Checkbox label="劣化なしで保存" {...form.getInputProps("compression.webpLossless", { type: "checkbox" })} />
      <Checkbox label="透明な部分の色も保つ" {...form.getInputProps("compression.webpExact", { type: "checkbox" })} />
    </>
  );
}

function LabeledSlider({ label, value, onChange, min, max }: { label: string; value: number; onChange: (value: number) => void; min: number; max: number }) {
  return (
    <div>
      <div className="epub-slider__label"><Text size="sm" fw={500}>{label}</Text><Text size="sm" c="dimmed">{value}</Text></div>
      <Slider label={null} aria-label={label} value={value} onChange={onChange} min={min} max={max} />
    </div>
  );
}
