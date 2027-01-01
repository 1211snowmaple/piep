import { Button, Skeleton, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { EmptyState } from "@/components/AsyncState";
import { dayTime } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { adminApi, type UpdateHistoryEntry } from "../api";
import { type AdminPage } from "../format";
import { PageHead } from "../shared";

function downtime(seconds: number | null): string {
  if (seconds === null) return "—";
  return seconds < 60 ? `${seconds}秒` : `${Math.round(seconds / 60)}分`;
}

export function updateResult({ result, from, to }: UpdateHistoryEntry): string {
  if (result === "applied") return "更新しました";
  if (result === "rolled_back") return `${to}に戻しました`;
  return from ? `起動しなかったため、${from}に戻しました` : "起動しませんでした";
}

/** サーバーのバージョンが変わった記録。設定の「更新の履歴」から開く。 */
export function UpdateHistoryPage({ go }: { go: (page: AdminPage) => void }) {
  const history = useQuery({ queryKey: ["update-history"], queryFn: adminApi.updateHistory });
  return (
    <>
      <PageHead title="更新の履歴" status="サーバーのバージョンが変わった記録です" actions={<Button variant="default" leftSection={<Icons.back size={IconSize.menu} />} onClick={() => go("settings")}>設定に戻る</Button>} />
      {history.isPending ? <Skeleton height={240} radius="lg" mt={24} /> : history.isError ? <Text className="adm-none">読み込めませんでした。</Text> : history.data.length === 0
        ? <EmptyState icon={Icons.history} title="まだ更新していません" description="サーバーを更新すると、ここに並びます。" />
        : (
          <table className="adm-table" aria-label="更新の履歴">
            <thead><tr><th>日時</th><th data-only-wide>バージョン</th><th>結果</th><th className="adm-end" data-only-wide>止まった時間</th></tr></thead>
            <tbody>
              {history.data.map((entry) => {
                const versions = `${entry.from ?? "—"} → ${entry.to}`;
                return (
                  <tr key={`${entry.at}-${entry.to}`}>
                    <td className="adm-time-cell">{dayTime(entry.at)}</td>
                    <td className="adm-num" data-only-wide>{versions}</td>
                    <td data-tone={entry.result === "failed" ? "bad" : undefined}>
                      {updateResult(entry)}
                      {entry.reason && <small>{entry.reason}</small>}
                      <small data-only-narrow>{versions}{entry.downtimeSeconds !== null && `・${downtime(entry.downtimeSeconds)}間停止`}</small>
                    </td>
                    <td className="adm-end" data-only-wide>{downtime(entry.downtimeSeconds)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
    </>
  );
}
