import { Button, Checkbox, NativeSelect, SegmentedControl, Skeleton } from "@mantine/core";
import { useInfiniteQuery } from "@tanstack/react-query";
import { EmptyState } from "@/components/AsyncState";
import { Icons, IconSize } from "@/lib/icons";
import { adminApi, type AuditEntry } from "../api";
import { useEntryState } from "../keepPlace";
import { stamp, stampWithOffset } from "../format";
import { RECORD_KINDS, recordKind } from "../recordFormat";
import { copyText, LoadFailed, PageHead } from "../shared";

const KINDS = [{ value: "all", label: "すべて" }, ...RECORD_KINDS];

const PAGE = 200;

function line(entry: AuditEntry): string {
  return [stampWithOffset(new Date(entry.at)), recordKind(entry.kind), entry.action, entry.ok ? "成功" : "失敗", entry.actor, entry.ip ?? "", entry.detail ?? ""].join("\t");
}

export function RecordsPage() {
  const [kind, setKind] = useEntryState<string>("kind", "all");
  const [failures, setFailures] = useEntryState<boolean>("failures", false);
  const records = useInfiniteQuery({
    queryKey: ["audit", kind, failures],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => adminApi.audit(kind === "all" ? null : kind, failures, pageParam),
    getNextPageParam: (last) => (last.length === PAGE ? last[last.length - 1]?.id ?? null : null),
  });
  const entries = records.data?.pages.flat() ?? [];
  const thisYear = new Date().getFullYear();
  const withYear = entries.some((entry) => new Date(entry.at).getFullYear() !== thisYear);
  const filtered = kind !== "all" || failures;
  const copy = () => {
    const head = ["日時", "種類", "出来事", "結果", "操作した人", "接続元", "詳しく"].join("\t");
    void copyText([head, ...entries.map(line)].join("\n"), `${entries.length}行をコピーしました。表計算に貼り付けられます。`);
  };
  return (
    <>
      <PageHead
        title="記録"
        status="このサーバーで起きたことを、新しい順に表示します"
        actions={<Button variant="default" leftSection={<Icons.copy size={IconSize.menu} />} disabled={entries.length === 0} onClick={copy}>表をコピー</Button>}
      />
      <div className="adm-toolbar">
        <SegmentedControl data-only-wide value={kind} onChange={setKind} data={KINDS} aria-label="種類" />
        <div data-only-narrow><NativeSelect value={kind} onChange={(event) => setKind(event.currentTarget.value)} data={KINDS} aria-label="種類" /></div>
        <Checkbox label="失敗のみ" checked={failures} onChange={(event) => setFailures(event.currentTarget.checked)} />
      </div>
      {records.isPending ? <Skeleton height={400} radius="lg" /> : records.isError && entries.length === 0 ? <LoadFailed query={records} /> : entries.length === 0 ? (
        <EmptyState
          icon={Icons.history}
          title={filtered ? "条件に合う記録がありません" : "記録はまだありません"}
          description={filtered ? "種類か「失敗のみ」を変えてください。" : "ログインや同期をすると、ここに並びます。"}
          action={filtered && <Button variant="default" onClick={() => { setKind("all"); setFailures(false); }}>条件をすべて解除</Button>}
        />
      ) : (
        <table className="adm-table" aria-label="記録">
          <thead><tr><th>日時</th><th>内容</th><th data-only-wide>種類</th><th data-only-wide>操作した人</th><th data-only-wide>接続元</th></tr></thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.id}>
                <td className="adm-time-cell">{stamp(new Date(entry.at), withYear)}</td>
                <td data-tone={entry.ok ? undefined : "bad"}>
                  {entry.action}{!entry.ok && "（失敗）"}
                  {entry.detail && <small>{entry.detail}</small>}
                  <small data-only-narrow>{[recordKind(entry.kind), entry.actor, entry.ip].filter(Boolean).join("・")}</small>
                </td>
                <td className="adm-num" data-only-wide data-tone="dim">{recordKind(entry.kind)}</td>
                <td className="adm-num" data-only-wide data-tone="dim">{entry.actor}</td>
                <td className="adm-num" data-only-wide data-tone="dim">{entry.ip ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {records.hasNextPage && <Button variant="default" mt="md" mx="auto" loading={records.isFetchingNextPage} onClick={() => void records.fetchNextPage()}>さらに読み込む</Button>}
    </>
  );
}
