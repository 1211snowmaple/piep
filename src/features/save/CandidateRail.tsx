import { ActionIcon, Divider, Loader, Progress, Stack, Text } from "@mantine/core";
import { Icons, IconSize } from "@/lib/icons";

/** 閉じた候補の列。取得・保存・中止は、開かなくてもここから押せる。 */
export function CandidateRail({ total, selected, stale, analysis, saving, save, onOpen, onLibrary }: {
  total: number;
  selected: number;
  stale: boolean;
  analysis: { label: string; running: boolean; disabled: boolean; onStart: () => void };
  saving: { text: string; current: number; total: number; canceling: boolean; onCancel: () => void } | null;
  save: { label: string; disabled: boolean; onStart: () => void };
  onOpen: () => void;
  onLibrary: () => void;
}) {
  return (
    <Stack className="candidate-rail" align="center" gap={4} py="sm" h="100%">
      <ActionIcon className="candidate-rail__action" variant="subtle" color="gray" size="lg" aria-label="保存候補を開く" onClick={onOpen}>
        <Icons.panelOpen size={IconSize.nav} />
      </ActionIcon>
      <Divider w={30} />
      <ActionIcon className="candidate-rail__action" variant="light" color={stale ? "yellow" : "piep"} size="lg" loading={analysis.running} disabled={analysis.disabled} aria-label={analysis.label} onClick={analysis.onStart}>
        {stale ? <Icons.retry size={IconSize.action} /> : <Icons.search size={IconSize.action} />}
      </ActionIcon>
      <div className="candidate-rail__summary" role="status" aria-label={total ? `保存候補 ${total}件中${selected}件を選択` : "保存候補はまだありません"}>
        <Icons.select size={IconSize.action} />
        <Text component="span" fz={9} fw={700}>{total ? `${selected}/${total}` : "–"}</Text>
      </div>
      <div className="candidate-rail__spacer" />
      {saving ? (
        <>
          <div className="candidate-rail__progress" role="status" aria-label={`${saving.canceling ? "中止しています" : saving.text} ${saving.current}/${saving.total}`}>
            {saving.canceling ? <Icons.pending size={IconSize.action} /> : <Loader size={IconSize.action} />}
            <Text component="span" fz={9} fw={700}>{saving.current}/{saving.total}</Text>
            <Progress value={saving.total > 0 ? (saving.current / saving.total) * 100 : 0} animated={!saving.canceling} color={saving.canceling ? "gray" : undefined} size={3} w={30} aria-hidden />
          </div>
          <ActionIcon className="candidate-rail__action" variant="outline" color="red" size="lg" loading={saving.canceling} disabled={saving.canceling} aria-label={saving.canceling ? "中止しています" : "保存を中止"} onClick={saving.onCancel}>
            <Icons.cancel size={IconSize.action} />
          </ActionIcon>
        </>
      ) : (
        <ActionIcon className="candidate-rail__action" variant="light" color="piep" size="lg" disabled={save.disabled} aria-label={save.label} onClick={save.onStart}>
          <Icons.collect size={IconSize.action} />
        </ActionIcon>
      )}
      <Divider w={30} />
      <ActionIcon className="candidate-rail__action" variant="subtle" color="gray" size="lg" aria-label="ライブラリを開く" onClick={onLibrary}>
        <Icons.library size={IconSize.action} />
      </ActionIcon>
    </Stack>
  );
}
