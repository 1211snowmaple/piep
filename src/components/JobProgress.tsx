import { Box, Group, Progress, Text, Tooltip } from "@mantine/core";
import { formatDuration, formatNumber, formatRate } from "@/lib/format";

interface JobProgressProps {
  /** いま動いている段階の短い説明。 */
  phase: string;
  processed?: number | null;
  total?: number | null;
  /** 1 秒あたりの件数。処理が測れる場合。 */
  rate?: number | null;
  etaSeconds?: number | null;
  elapsedSeconds?: number | null;
  unit?: string;
  color?: string;
  /** バーの下の追加の行。扱えなかった件数など。 */
  note?: string | null;
  active?: boolean;
}

/**
 * アプリの長い処理すべてで使う、唯一の進み具合の表示。
 *
 * 残り量が分からない処理でも、何をしていて、どれくらい続けているかは示す。
 * 不定のバーだけでは、アプリが応答しなくなったのかと思わせる。
 */
export function JobProgress({
  phase,
  processed = null,
  total = null,
  rate = null,
  etaSeconds = null,
  elapsedSeconds = null,
  unit = "件",
  color,
  note = null,
  active = true,
}: JobProgressProps) {
  const determinate = typeof processed === "number" && typeof total === "number" && total > 0;
  const percent = determinate ? Math.min(100, (processed / total) * 100) : 0;

  return (
    <Box role="status" aria-live="polite">
      <Group justify="space-between" wrap="nowrap" gap="xs" mb={6}>
        <Text size="sm" fw={600} className="identity-name">{phase}</Text>
        {determinate && (
          <Text size="sm" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>
            {formatNumber(processed)} / {formatNumber(total)}{unit}（{percent.toFixed(percent < 10 ? 1 : 0)}%）
          </Text>
        )}
      </Group>
      <Tooltip label={determinate ? `${percent.toFixed(1)}%` : "残り時間を計測しています"} disabled={!active}>
        <Progress
          value={determinate ? percent : 100}
          animated={active}
          striped={active && !determinate}
          color={color}
          aria-label={phase}
          {...(determinate
            ? { "aria-valuenow": Math.round(percent), "aria-valuemin": 0, "aria-valuemax": 100 }
            : {})}
        />
      </Tooltip>
      <Group justify="space-between" wrap="nowrap" gap="xs" mt={6}>
        <Text size="xs" c="dimmed">
          {rate ? `${formatRate(rate, unit)}` : elapsedSeconds ? `経過 ${formatDuration(elapsedSeconds)}` : "計測中…"}
        </Text>
        <Text size="xs" c="dimmed">
          {etaSeconds !== null && etaSeconds !== undefined && etaSeconds > 0
            ? `残り約 ${formatDuration(etaSeconds)}`
            : rate && elapsedSeconds
              ? `経過 ${formatDuration(elapsedSeconds)}`
              : ""}
        </Text>
      </Group>
      {note && <Text size="xs" c="dimmed" mt={4}>{note}</Text>}
    </Box>
  );
}
