import { useState } from "react";
import { ActionIcon, Button, Checkbox, SegmentedControl, Tooltip } from "@mantine/core";
import { EmptyState } from "@/components/AsyncState";
import { transitionContent } from "@/lib/contentTransition";
import { formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import type { UpdateJobSnapshot } from "./updateJobs";
import { candidateStatusMeta, isSavableCandidate, isSettledCandidateStatus } from "./updateCandidates";
import { UpdateWorkRow } from "./UpdateWorkRow";

const PAGE_SIZE = 60;

/** 候補の種類ごとの見た目。色は意味に対応させ、数は増やさない。 */
const KINDS = {
  new: { label: "新作", color: "piep" },
  sequel: { label: "シリーズの新作", color: "leaf" },
  revision: { label: "改稿", color: "orange" },
} as const;

/**
 * 見つかったものを選り分ける画面。
 *
 * 「新作」「シリーズの新作」「改稿」は判断の重さが違う — 改稿は手元の版を置き換えるので、
 * 新作をまとめて取り込むついでに混ぜたくない。だから既定は分けて見せる。
 */
export function CandidatesPanel({ candidates, selectedIds, selectableIds, running, saving, allowQueuedSelection, hasMore, jobActive, onSelect, onClearSelection, onSave, onLoadMore, onDismiss }: {
  candidates: UpdateJobSnapshot["candidates"];
  selectedIds: Set<number>;
  selectableIds: number[];
  running: boolean;
  saving: boolean;
  allowQueuedSelection: boolean;
  hasMore: boolean;
  jobActive: boolean;
  onSelect: (ids: number[], checked: boolean) => void;
  onClearSelection: () => void;
  onSave: () => void;
  onLoadMore: () => void;
  onDismiss: (candidate: UpdateJobSnapshot["candidates"][number]) => void;
}) {
  const [kind, setKind] = useState<string>("all");
  // 済んだものは畳む。数は残す - 「無かったこと」にはしない。
  const [showSettled, setShowSettled] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  if (!candidates.length) {
    return jobActive
      ? <EmptyState icon={Icons.pending} title="確認を続けています" description="見つかった作品は、ここに順に並びます。" />
      : <EmptyState icon={Icons.confirm} title="保存できる候補はありません" description="保留になった作品と理由は、この回の詳細で確認できます。" />;
  }
  const settled = candidates.filter((candidate) => isSettledCandidateStatus(candidate.status));
  const open = candidates.filter((candidate) => !isSettledCandidateStatus(candidate.status));
  if (!open.length && !showSettled && jobActive) {
    return <EmptyState icon={Icons.pending} title="確認を続けています" description="いま出せる候補は処理が済んでいます。終わるまでに、新しい候補が増えることがあります。" />;
  }
  if (!open.length && !showSettled && !hasMore) {
    return (
      <EmptyState
        icon={Icons.confirm}
        title="候補はすべて処理しました"
        description={`見つかった${formatNumber(settled.length)}作品は、保存かスキップが済んでいます。`}
        action={<Button variant="default" onClick={() => setShowSettled(true)}>対応済みの作品を表示</Button>}
      />
    );
  }
  const listed = showSettled ? candidates : open;
  const counts = listed.reduce<Record<string, number>>((totals, candidate) => {
    totals[candidate.kind] = (totals[candidate.kind] ?? 0) + 1;
    return totals;
  }, {});
  const shown = kind === "all" ? listed : listed.filter((candidate) => candidate.kind === kind);
  const visible = shown.slice(0, visibleCount);
  const shownSelectable = shown.filter((candidate) => isSavableCandidate(candidate, allowQueuedSelection)).map((candidate) => candidate.id);
  const shownSelected = shownSelectable.filter((id) => selectedIds.has(id)).length;
  const allShownSelected = shownSelectable.length > 0 && shownSelected === shownSelectable.length;
  const selectedCount = selectableIds.filter((id) => selectedIds.has(id)).length;
  const selectedOutsideShown = selectedCount - visible.filter((candidate) => isSavableCandidate(candidate, allowQueuedSelection) && selectedIds.has(candidate.id)).length;
  const changeKind = (value: string) => transitionContent(() => { setKind(value); setVisibleCount(PAGE_SIZE); }, {
    content: () => document.querySelector<HTMLElement>(".update-works"),
  });

  return (
    <>
      <div className="updates-panel-bar">
        <SegmentedControl
          size="xs"
          aria-label="候補の種類"
          value={kind}
          onChange={changeKind}
          data={[
            { value: "all", label: `すべて ${formatNumber(listed.length)}` },
            ...Object.entries(KINDS).filter(([value]) => counts[value]).map(([value, item]) => ({ value, label: `${item.label} ${formatNumber(counts[value])}` })),
          ]}
        />
        <div className="updates-panel-bar__end">
          <Button variant="default" disabled={!selectedCount} onClick={onClearSelection}>選択を解除</Button>
          <Button miw="9.5rem" disabled={!selectedCount || running} loading={saving} onClick={onSave}>{selectedCount ? `${formatNumber(selectedCount)}作品を保存` : "作品を保存"}</Button>
        </div>
      </div>
      <div className="update-works-card">
        <div className="update-works-card__head">
          <Checkbox
            label="表示中の作品をすべて選択"
            checked={allShownSelected}
            indeterminate={shownSelected > 0 && !allShownSelected}
            disabled={!shownSelectable.length}
            onChange={() => onSelect(shownSelectable, !allShownSelected)}
          />
          <span>{formatNumber(selectedCount)}作品を選択中{selectedOutsideShown > 0 && `（うち${formatNumber(selectedOutsideShown)}作品は表示していません）`}</span>
        </div>
        <ul className="update-works">
          {visible.map((candidate) => {
            const failed = candidate.status === "held" || candidate.status === "failed";
            return (
              <UpdateWorkRow
                key={candidate.id}
                source={candidate.source}
                sourceId={candidate.sourceId}
                workId={candidate.workId}
                title={candidate.title}
                metadata={candidate.metadata}
                fallback={[candidate.targetLabel, candidate.subtitle].filter(Boolean).join("・")}
                kind={KINDS[candidate.kind]}
                status={candidate.status === "candidate" ? null : candidateStatusMeta(candidate)}
                detail={failed ? candidate.error : null}
                select={{ label: `${candidate.title}を選択`, checked: selectedIds.has(candidate.id), disabled: !isSavableCandidate(candidate, allowQueuedSelection), onChange: (checked) => onSelect([candidate.id], checked) }}
                end={isSavableCandidate(candidate) && (
                  <Tooltip label="候補から外す（「保留」から戻せます）">
                    <ActionIcon variant="subtle" color="gray" aria-label={`${candidate.title}を候補から外す`} onClick={() => onDismiss(candidate)}>
                      <Icons.hide size={IconSize.action} />
                    </ActionIcon>
                  </Tooltip>
                )}
              />
            );
          })}
        </ul>
      </div>
      {(shown.length > visible.length || hasMore || settled.length > 0) && (
        <div className="updates-panel-foot">
          {shown.length > visible.length && <Button variant="default" onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}>さらに表示（残り{formatNumber(shown.length - visible.length)}作品）</Button>}
          {hasMore && <Button variant="default" onClick={onLoadMore}>続きの候補を読み込む</Button>}
          {settled.length > 0 && <Button variant="default" onClick={() => { setShowSettled((current) => !current); setVisibleCount(PAGE_SIZE); }}>対応済みの{formatNumber(settled.length)}作品を{showSettled ? "隠す" : "表示"}</Button>}
        </div>
      )}
    </>
  );
}
