import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, CopyButton, Group, Paper, Stack, Text } from "@mantine/core";
import { formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";

export const JSON_INITIAL_RENDER_CHARS = 50_000;
const JSON_RENDER_STEP_CHARS = 50_000;
export const JSON_MAX_RENDER_CHARS = 300_000;

function stringifyJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2) ?? "{}";
  } catch (error) {
    return `保存データを表示できません: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * 文字列化は 1 回だけ行い、先頭の上限分だけを DOM に置く。数 MB の <pre> を
 * ブラウザーにレイアウトさせずに、コピーでは全文を取れる。
 */
export function BoundedJsonView({
  value,
  jsonText,
  description = "保存している情報（JSON形式）",
  actions,
}: {
  value?: unknown;
  /** 直列化済みの JSON。わざと parse や stringify をやり直さない。 */
  jsonText?: string;
  description?: string;
  actions?: ReactNode;
}) {
  const json = useMemo(
    () => jsonText ?? stringifyJson(value),
    [jsonText, value],
  );
  const [renderLimit, setRenderLimit] = useState(JSON_INITIAL_RENDER_CHARS);

  useEffect(() => setRenderLimit(JSON_INITIAL_RENDER_CHARS), [json]);

  const visibleLength = Math.min(json.length, renderLimit, JSON_MAX_RENDER_CHARS);
  const visibleJson = json.slice(0, visibleLength);
  const canShowMore = visibleLength < json.length && visibleLength < JSON_MAX_RENDER_CHARS;
  const capped = json.length > JSON_MAX_RENDER_CHARS && visibleLength >= JSON_MAX_RENDER_CHARS;

  return (
    <Stack gap="sm">
      <Group justify="space-between">
        <Text size="sm" c="dimmed">{description}・{formatNumber(json.length)}字</Text>
        <Group gap="xs">
          <CopyButton value={json}>{({ copied, copy }) => <Button variant="default" leftSection={copied ? <Icons.confirm size={IconSize.menu} /> : <Icons.copy size={IconSize.menu} />} onClick={copy}>{copied ? "コピーしました" : "すべてコピー"}</Button>}</CopyButton>
          {actions}
        </Group>
      </Group>
      <Paper className="json-view" withBorder>
        <pre>{visibleJson}{visibleLength < json.length ? `\n\n… 残り${formatNumber(json.length - visibleLength)}字は省略しています` : ""}</pre>
      </Paper>
      {canShowMore && (
        <Group justify="center">
          <Button variant="default" size="xs" onClick={() => setRenderLimit((current) => Math.min(current + JSON_RENDER_STEP_CHARS, JSON_MAX_RENDER_CHARS))}>
            さらに表示
          </Button>
        </Group>
      )}
      {capped && <Text size="xs" c="dimmed" ta="center">先頭の{formatNumber(JSON_MAX_RENDER_CHARS)}字までを表示しています。「すべてコピー」では全体をコピーします</Text>}
    </Stack>
  );
}
