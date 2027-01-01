import { foldText } from "@shared/searchText";
import { useMemo, useState } from "react";
import { Button, Checkbox, Pagination, Select, Text, TextInput } from "@mantine/core";
import { useMutation, useQuery } from "@tanstack/react-query";
import { notifications } from "@mantine/notifications";
import { listDeferredUpdateCandidatesCommand, recheckDeferredUpdateCandidatesCommand, type DeferredUpdateCandidate } from "@/services/updateJobApi";
import { errorMessage, formatNumber } from "@/lib/format";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { Icons, IconSize } from "@/lib/icons";
import { acquisitionStatusMeta } from "@/lib/acquisition";
import { UpdateWorkRow } from "./UpdateWorkRow";

const PAGE_SIZE = 40;
/** 投稿ごとの閲覧条件は一件ずつ取りに行くので、一度に確かめる数を抑える。 */
const ACCESS_LIMIT = 20;

function candidateReason(row: DeferredUpdateCandidate): { reason: string; category: string } {
  let reason = "候補から外した作品です。再確認すると候補に戻ります。";
  let category = row.status === "dismissed" ? "dismissed" : "held";
  try {
    const payload = JSON.parse(row.payloadJson);
    reason = payload.holdReason || reason;
    if (row.status === "held") category = payload.holdKind || "held";
  } catch { /* 古い metadata は JSON でないことがある。 */ }
  return { reason, category };
}

export function DeferredCandidatesPanel({ onRechecked }: { onRechecked: (jobId: string) => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string | null>("all");
  const [page, setPage] = useState(1);
  const [refreshPostAccess, setRefreshPostAccess] = useState(false);
  const query = useQuery({ queryKey: ["deferred-candidates"], queryFn: listDeferredUpdateCandidatesCommand });
  const mutation = useMutation({
    mutationFn: ({ keys, refreshPostAccess }: { keys: string[]; refreshPostAccess: boolean }) => recheckDeferredUpdateCandidatesCommand(keys, refreshPostAccess),
    onSuccess: (job) => { setSelected(new Set()); onRechecked(job.jobId); },
    onError: (error) => notifications.show({ color: "red", title: "再確認を開始できません", message: errorMessage(error) }),
  });
  const rows = useMemo(() => query.data ?? [], [query.data]);
  const decoratedRows = useMemo(() => rows.map((row) => ({ row, ...candidateReason(row) })), [rows]);
  const filteredRows = useMemo(() => decoratedRows.filter(({ row, reason, category }) => {
    if (statusFilter !== "all" && category !== statusFilter) return false;
    const needle = foldText(search);
    if (!needle) return true;
    return foldText(`${row.title} ${row.metadata?.authorName ?? ""} ${row.source} ${row.sourceId} ${reason}`).includes(needle);
  }), [decoratedRows, search, statusFilter]);
  const pageCount = Math.ceil(filteredRows.length / PAGE_SIZE);
  const currentPage = Math.min(page, Math.max(1, pageCount));
  const visibleRows = filteredRows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
  const visibleKeys = visibleRows.map(({ row }) => `${row.source}:${row.sourceId}`);
  const keys = filteredRows.map(({ row }) => `${row.source}:${row.sourceId}`);
  const selectedKeys = keys.filter((key) => selected.has(key));
  if (query.isLoading) return <LoadingState />;
  if (query.error) return <ErrorState error={query.error} retry={() => query.refetch()} />;
  const tooMany = refreshPostAccess && selectedKeys.length > ACCESS_LIMIT;
  const visibleSelected = visibleKeys.filter((key) => selected.has(key)).length;
  const allVisibleSelected = visibleKeys.length > 0 && visibleSelected === visibleKeys.length;
  const select = (changed: string[], checked: boolean) => setSelected((previous) => {
    const next = new Set(previous);
    changed.forEach((key) => { if (checked) next.add(key); else next.delete(key); });
    return next;
  });
  if (!rows.length) return <EmptyState icon={Icons.confirm} title="保留の作品はありません" description="保存できなかった作品と、候補から外した作品が、理由と一緒に並びます。" />;
  return <>
    <div className="updates-panel-bar">
      <TextInput className="updates-panel-bar__search" aria-label="保留の作品を検索" placeholder="タイトル・作者・理由・作品IDを検索" leftSection={<Icons.search size={IconSize.menu} />} value={search} onChange={(event) => { setSearch(event.currentTarget.value); setPage(1); }} />
      <Select w={170} aria-label="理由で絞り込み" allowDeselect={false} value={statusFilter} onChange={(value) => { setStatusFilter(value); setPage(1); }} data={[{ value: "all", label: "すべての理由" }, { value: "incomplete", label: "一部保存" }, { value: "unavailable", label: "見つからない" }, { value: "restricted", label: "閲覧条件待ち" }, { value: "error", label: "取得エラー" }, { value: "dismissed", label: "非表示" }, { value: "held", label: "その他の保留" }]} />
      <div className="updates-panel-bar__end">
        <Button variant="default" disabled={!selectedKeys.length || mutation.isPending} onClick={() => setSelected(new Set())}>選択を解除</Button>
        <Button miw="9.5rem" disabled={!selectedKeys.length || tooMany} loading={mutation.isPending} onClick={() => mutation.mutate({ keys: selectedKeys, refreshPostAccess })}>{selectedKeys.length ? `${formatNumber(selectedKeys.length)}作品を再確認` : "作品を再確認"}</Button>
      </div>
    </div>
    <div className="update-works-card">
      <div className="update-works-card__head">
        <Checkbox label="表示中の作品をすべて選択" checked={allVisibleSelected} indeterminate={visibleSelected > 0 && !allVisibleSelected} disabled={!visibleKeys.length || mutation.isPending} onChange={() => select(visibleKeys, !allVisibleSelected)} />
        <Checkbox label={`閲覧条件も確認（${ACCESS_LIMIT}作品まで）`} checked={refreshPostAccess} error={tooMany} disabled={mutation.isPending} onChange={(event) => setRefreshPostAccess(event.currentTarget.checked)} />
      </div>
      {filteredRows.length === 0 && <Text size="sm" c="dimmed" ta="center" p="xl">条件に合う作品はありません。</Text>}
      <ul className="update-works">
        {visibleRows.map(({ row, reason, category }) => {
          const key = `${row.source}:${row.sourceId}`;
          return <UpdateWorkRow
            key={key}
            source={row.source}
            sourceId={row.sourceId}
            workId={row.workId}
            title={row.title}
            metadata={row.metadata}
            status={acquisitionStatusMeta(category)}
            detail={reason}
            select={{ label: `${row.title}を再確認`, checked: selected.has(key), disabled: mutation.isPending, onChange: (checked) => select([key], checked) }}
          />;
        })}
      </ul>
    </div>
    {pageCount > 1 && <div className="updates-panel-foot"><Pagination size="sm" total={pageCount} value={currentPage} onChange={setPage} aria-label="保留の作品のページ" /></div>}
  </>;
}
