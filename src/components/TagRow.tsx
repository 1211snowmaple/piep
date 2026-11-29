import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Badge, Group, Popover, Text, Tooltip } from "@mantine/core";
import { useAppNavigate } from "@/app/router";
import { fitTagRow, observeTagRow } from "@shared/tagRow";

const GAP = 5;

function tagHref(tag: string) {
  return `/library?${new URLSearchParams({ tag })}`;
}

/**
 * Shows as many tags as the row can actually hold, with the remainder behind a
 * "+N" chip. A fixed cap wasted the space left over on wide cards and clipped
 * tags on narrow ones, so the count is measured from the rendered widths and
 * re-measured whenever the row resizes.
 */
export function TagRow({ tags, interactive = true }: { tags: string[]; interactive?: boolean }) {
  const navigate = useAppNavigate();
  const rowRef = useRef<HTMLDivElement>(null);
  const [hiddenTags, setHiddenTags] = useState<string[]>([]);
  const [clippedTags, setClippedTags] = useState<string[]>([]);

  const measure = useCallback(() => {
    const row = rowRef.current;
    if (!row) return;
    const visible = fitTagRow(row, GAP);
    if (visible === null) return;
    const items = [...row.querySelectorAll<HTMLElement>("[data-tag]")];
    const clipped = items.slice(0, visible).flatMap((item, index) => {
      const label = item.querySelector<HTMLElement>(".mantine-Badge-label");
      return label && label.scrollWidth > label.clientWidth + 1 ? [tags[index]] : [];
    });
    setClippedTags((current) => clipped.length === current.length && clipped.every((tag, i) => tag === current[i]) ? current : clipped);
    setHiddenTags((current) => {
      const next = tags.slice(visible);
      return next.length === current.length && next.every((tag, i) => tag === current[i]) ? current : next;
    });
  }, [tags]);

  useLayoutEffect(measure, [measure]);
  useEffect(() => {
    const row = rowRef.current;
    return row ? observeTagRow(row, measure) : undefined;
  }, [measure]);

  if (!tags.length) return null;

  return (
    <div className="work-card__tags" ref={rowRef}>
      {tags.map((tag) => {
        const badge = <Badge key={tag} data-tag component="a" href={`#${tagHref(tag)}`} variant="light" color="gray" size="xs" className="work-card__tag" tabIndex={interactive ? undefined : -1} aria-hidden={interactive ? undefined : true} onClick={(event) => { event.preventDefault(); event.stopPropagation(); navigate(tagHref(tag)); }}>{tag}</Badge>;
        return clippedTags.includes(tag) ? <Tooltip key={tag} label={tag} disabled={!interactive} multiline maw="min(480px, calc(100vw - 24px))" styles={{ tooltip: { overflowWrap: "anywhere" } }}>{badge}</Tooltip> : badge;
      })}
      <TagOverflow tags={hiddenTags} interactive={interactive} />
    </div>
  );
}

function TagOverflow({ tags, interactive }: { tags: string[]; interactive: boolean }) {
  const navigate = useAppNavigate();
  const [opened, setOpened] = useState(false);
  useEffect(() => { if (!interactive) setOpened(false); }, [interactive]);

  return (
    <Popover opened={opened} onChange={setOpened} position="top-end" withArrow shadow="md" withinPortal>
      <Popover.Target>
        <Badge
          data-tag-overflow
          component="button"
          type="button"
          className="work-card__tag-overflow"
          variant="outline"
          color="piep"
          size="xs"
          aria-label={tags.length ? `残りのタグ ${tags.join("、")}` : "残りのタグ"}
          aria-expanded={opened}
          aria-hidden={interactive ? undefined : true}
          tabIndex={interactive ? undefined : -1}
          disabled={!interactive}
          onClick={(event) => { event.stopPropagation(); setOpened((value) => !value); }}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <span data-tag-overflow-count>{`+${tags.length}`}</span>
        </Badge>
      </Popover.Target>
      <Popover.Dropdown className="work-card__tag-popover" onClick={(event) => event.stopPropagation()}>
        <Text size="xs" c="dimmed" mb={7}>タグで絞り込む</Text>
        <Group gap={6} maw={320} className="tag-overflow__list">
          {tags.map((tag) => (
            <Badge className="tag-overflow__tag" component="button" type="button" key={tag} size="sm" variant="light" color="piep" onClick={() => { setOpened(false); navigate(tagHref(tag)); }}>
              #{tag}
            </Badge>
          ))}
        </Group>
      </Popover.Dropdown>
    </Popover>
  );
}
