import { useMemo, useState } from "react";
import { ActionIcon, SegmentedControl, Select, Text, Tooltip } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { searchShelf, shelfEntriesByIds } from "@/features/library/shelf";
import { errorMessage } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import type { ShelfEntry } from "@/types/library";
import type { TemplatePreview } from "@/types/epub";
import { PreviewFrame } from "./PreviewFrame";

type PreviewTarget = "info" | "cover" | "page" | "nav" | "opf";

const TARGETS: { value: PreviewTarget; label: string }[] = [
  { value: "info", label: "作品情報" },
  { value: "cover", label: "表紙" },
  { value: "page", label: "本文" },
  { value: "nav", label: "目次" },
  { value: "opf", label: "書誌" },
];

/** いまの書きかけで組んだ見本。 */
export function TemplatePreviewPane({ preview, loading, error, sampleId, onSampleChange, onRefresh }: {
  preview: TemplatePreview | undefined;
  loading: boolean;
  error: unknown;
  sampleId: string | null;
  onSampleChange: (id: string | null) => void;
  onRefresh: () => void;
}) {
  const [target, setTarget] = useState<PreviewTarget>("info");
  const label = TARGETS.find((item) => item.value === target)?.label ?? "";
  const document = preview?.[target] ?? null;
  return (
    <aside className="template-preview" aria-label="プレビュー">
      <SegmentedControl fullWidth size="xs" aria-label="プレビューする部分" value={target} onChange={(value) => setTarget(value as PreviewTarget)} data={TARGETS} />
      <div className="template-preview__paper" aria-busy={loading || undefined}>
        {error ? <div className="template-preview__message"><Icons.error size={IconSize.feature} /><b>{label}を表示できません</b><Text size="xs">{errorMessage(error)}</Text></div>
          : !preview ? null
            : !document ? <div className="template-preview__message"><Text size="sm">{target === "cover" ? "表紙のページは作られません。テンプレートでオフにしているか、作品に表紙の画像がありません。" : "このテンプレートでは作られない部分です"}</Text></div>
              : target === "opf" ? <pre className="template-studio__source" tabIndex={0}>{document}</pre>
                : <PreviewFrame html={document} css={preview.css} label={label} />}
      </div>
      {preview && !error && preview.issues.length > 0 && (
        <div className="template-preview__issues" role="alert">
          <b>このままでは、開けないEPUBになります</b>
          {preview.issues.map((issue, index) => <p key={index}>{issue.location}：{issue.message}</p>)}
        </div>
      )}
      <div className="template-preview__foot">
        <SamplePicker sampleId={sampleId} onChange={onSampleChange} />
        <Tooltip label="プレビューを更新"><ActionIcon variant="default" size={36} aria-label="プレビューを更新" loading={loading} onClick={onRefresh}><Icons.retry size={IconSize.action} /></ActionIcon></Tooltip>
      </div>
    </aside>
  );
}

/** 見本にする作品を棚から選ぶ。選ばなければ、同梱の見本で組む。 */
function SamplePicker({ sampleId, onChange }: { sampleId: string | null; onChange: (id: string | null) => void }) {
  const [query, setQuery] = useState("");
  const recent = useQuery({
    queryKey: ["template-preview-works", query],
    queryFn: () => searchShelf({ text: query || null, limit: 20, sortBy: "saved", sortOrder: "desc" }),
    staleTime: 30_000,
  });
  const current = useQuery({
    queryKey: ["template-preview-work", sampleId],
    queryFn: (): Promise<ShelfEntry[]> => (sampleId === null ? Promise.resolve([]) : shelfEntriesByIds([sampleId])),
    enabled: sampleId !== null,
  });
  const options = useMemo(() => {
    const items = [...(current.data ?? []), ...(recent.data?.items ?? [])];
    const seen = new Set<string>();
    return items.filter((item) => (seen.has(item.id) ? false : seen.add(item.id)));
  }, [current.data, recent.data]);
  return (
    <Select
      flex={1}
      miw={0}
      aria-label="プレビューに使う作品"
      placeholder="見本の作品"
      searchable
      clearable
      nothingFoundMessage="該当する作品がありません"
      data={options.map((work) => ({ value: work.id, label: work.title }))}
      value={sampleId}
      searchValue={query}
      onSearchChange={setQuery}
      onChange={onChange}
    />
  );
}
