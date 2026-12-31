import { useState } from "react";
import { Button, Select, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { Icons, IconSize } from "@/lib/icons";
import { errorMessage } from "@/lib/format";
import { previewEpubTemplate } from "@/services/epubApi";
import type { ShelfEntry } from "@/types/library";
import type { EpubExportSettings } from "./exportSettings";
import { PreviewFrame } from "./PreviewFrame";

/** 書き出す本の見本。いまの設定で組んだ表紙・作品情報・目次を、書き出す前に見せる。 */
export function BookSample({ works, templateName, writingMode }: { works: ShelfEntry[]; templateName: string; writingMode: EpubExportSettings["writingMode"] }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const work = works.find((item) => item.id === chosen) ?? works[0];
  const sample = useQuery({
    queryKey: ["epub-template-preview", templateName, work?.id ?? null, writingMode],
    queryFn: () => previewEpubTemplate(templateName, work.id, { writingMode }),
    enabled: Boolean(work),
    staleTime: 30_000,
  });
  if (!work) return null;
  const sheets = [
    { label: "表紙", html: sample.data?.cover },
    { label: "作品情報", html: sample.data?.info },
    { label: "目次", html: sample.data?.nav },
  ];
  return (
    <section className="epub-section" aria-label="本の見本">
      <div className="epub-section__head">
        <h2>本の見本</h2>
        <Select
          className="epub-sample__picker"
          aria-label="見本にする作品"
          allowDeselect={false}
          data={works.map((item) => ({ value: item.id, label: item.title }))}
          value={work.id}
          onChange={setChosen}
        />
      </div>
      <div className="epub-sample">
        {sample.error ? (
          <div className="epub-sample__error" role="alert">
            <Text size="sm" className="async-error-message">見本を作れませんでした。{errorMessage(sample.error)}</Text>
            <Button variant="default" size="xs" leftSection={<Icons.retry size={IconSize.menu} />} onClick={() => sample.refetch()}>再試行</Button>
          </div>
        ) : sheets.map(({ label, html }) => (
          <figure key={label} className="epub-sample__sheet">
            <div className="epub-sample__paper" aria-busy={sample.isLoading || undefined}>
              {html
                ? <PreviewFrame html={html} css={sample.data?.css ?? ""} label={label} className="epub-sample__frame" inert />
                : !sample.isLoading && <span>{label === "表紙" ? "表紙のページはありません" : "このテンプレートでは作りません"}</span>}
            </div>
            <figcaption>{label}</figcaption>
          </figure>
        ))}
      </div>
    </section>
  );
}
