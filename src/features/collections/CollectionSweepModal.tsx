import { useState } from "react";
import { Alert, Button, Group, Modal, Text } from "@mantine/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { dismissSweptSuggestions, listCollectionSuggestions, sweepCollectionCandidates } from "@/services/collectionApi";
import { isTauriRuntime } from "@/services/dbApi";
import type { SavedSearchSuggestion } from "@/types/collections";
import { RejectedSuggestionsModal } from "./RejectedSuggestionsModal";
import { SuggestionInbox } from "./SuggestionInbox";
import { settleReviews } from "./suggestionReviews";
import "./discovery.css";

/** 閉じたら、手を付けなかった候補は捨てる。保留と直しかけの候補は残す。
 *
 * **残しておくと、次に開いたときも同じ顔ぶれが並ぶ。** 走査は同じ棚から同じ規則で
 * 探すので、貯めても増えるのは「見送ったもの」だけだった。捨てるのは走査で
 * 作ったものに限り、否定は記録しない（`dismiss_swept_suggestions` は消すだけで、
 * 「同じ組合せを二度と出さない」とは覚えない）。だから次の走査でまた出てくる。 */
export function CollectionSweepModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const runtime = isTauriRuntime();
  const queryClient = useQueryClient();
  const [savedSearchIdeas, setSavedSearchIdeas] = useState<SavedSearchSuggestion[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [rejectedOpen, setRejectedOpen] = useState(false);
  const pending = useQuery({ queryKey: ["collection-suggestions", "pending"], queryFn: () => listCollectionSuggestions("pending") });
  const sweep = useMutation({
    mutationFn: () => settleReviews().then(sweepCollectionCandidates),
    onSuccess: (result) => { queryClient.invalidateQueries({ queryKey: ["collection-suggestions"] }); setSavedSearchIdeas(result.savedSearchSuggestions); setNote(result.note); },
  });

  const close = () => {
    // 採用や名前の案を待つ間に閉じると、その候補ごと捨ててしまう。
    if (reviewBusy) return;
    onClose();
    if (!runtime) return;
    // 閉じる操作を待たせない。消え終わってから一覧を組み直す。
    void settleReviews()
      .then(dismissSweptSuggestions)
      .then(() => queryClient.invalidateQueries({ queryKey: ["collection-suggestions"] }))
      .catch(() => undefined);
  };

  return <><Modal opened={opened} onClose={close} title="コレクションの候補" size="min(1040px, calc(100vw - 64px))" xOffset={12} yOffset={16} keepMounted closeButtonProps={{ "aria-label": "コレクションの候補を閉じる", disabled: reviewBusy }} classNames={{ content: "discovery-modal", body: "discovery-modal__body", header: "discovery-modal__header" }}>
    <Group className="discovery-toolbar" justify="space-between" align="center" gap="sm"><Text size="sm" c="dimmed">本文のリンク、シリーズ、作者、題、内容の近さを調べます。作成を押すまで、コレクションは作られません。</Text><Button variant={(pending.data?.length ?? 0) > 0 ? "default" : "filled"} size="sm" leftSection={<Icons.search size={IconSize.menu} />} loading={sweep.isPending} disabled={reviewBusy} onClick={() => sweep.mutate()}>{(pending.data?.length ?? 0) > 0 ? "探し直す" : "候補を探す"}</Button></Group>
    {sweep.error && <Alert color="red" title="候補を探せません">{errorMessage(sweep.error)}</Alert>}
    <SuggestionInbox sweeping={sweep.isPending} savedSearchIdeas={savedSearchIdeas} note={note} onBusyChange={setReviewBusy} />
    <div className="discovery-modal__footnote"><Text size="xs" c="dimmed">閉じても、保留と直しかけの候補は残ります。ほかの候補は、次に開いたときにまた探せます。</Text><div><Button variant="subtle" color="gray" size="compact-sm" disabled={reviewBusy} onClick={() => setRejectedOpen(true)}>外した候補</Button><Button variant="subtle" color="gray" size="compact-sm" disabled={reviewBusy} onClick={close}>閉じる</Button></div></div>
  </Modal>
  <RejectedSuggestionsModal opened={rejectedOpen} onClose={() => setRejectedOpen(false)} />
  </>;
}
