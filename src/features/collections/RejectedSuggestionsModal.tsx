import { Alert, Button, Loader, Modal, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { invalidateShelf } from "@/features/library/shelf";
import { errorMessage, formatNumber } from "@/lib/format";
import { listCollectionSuggestions, restoreCollectionSuggestion } from "@/services/collectionApi";

/** 候補から外した組合せの一覧。外した直後の知らせを閉じたあとでも、ここから戻せる。 */
export function RejectedSuggestionsModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const rejected = useQuery({ queryKey: ["collection-suggestions", "rejected"], queryFn: () => listCollectionSuggestions("rejected"), enabled: opened });
  const restore = useMutation({
    mutationFn: restoreCollectionSuggestion,
    onSuccess: () => { void invalidateShelf(queryClient); },
    onError: (error) => notifications.show({ color: "red", title: "元に戻せません", message: errorMessage(error) }),
  });
  const items = [...(rejected.data ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return <Modal opened={opened} onClose={onClose} title="候補から外した組合せ" size="lg" closeButtonProps={{ "aria-label": "外した組合せの一覧を閉じる" }}>
    <Text size="sm" c="dimmed" mb="sm">元に戻すと、判断待ちの候補に戻ります。</Text>
    {rejected.isPending ? <div className="discovery-empty" role="status"><Loader size="sm" /></div>
      : rejected.error ? <Alert color="red" title="一覧を読み込めません">{errorMessage(rejected.error)}</Alert>
      : items.length === 0 ? <div className="discovery-empty"><Text size="sm" c="dimmed">外した組合せはありません。</Text></div>
      : <ul className="discovery-rejected">{items.map((item) => <li key={item.id}>
        <div><Text size="sm" fw={650}>{item.proposedName}</Text><Text size="xs" c="dimmed">{formatNumber(item.members.length)}作品 · {[...new Set(item.members.map((member) => member.authorName))].join("、")} · {new Date(item.updatedAt).toLocaleDateString("ja-JP")}に外しました</Text></div>
        <Button variant="default" size="compact-sm" aria-label={`「${item.proposedName}」を元に戻す`} disabled={restore.isPending} onClick={() => restore.mutate(item.id)}>元に戻す</Button>
      </li>)}</ul>}
  </Modal>;
}
