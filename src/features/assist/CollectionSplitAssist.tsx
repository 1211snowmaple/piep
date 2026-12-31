import { useEffect, useState } from "react";
import { Button, Modal, Stack, Text } from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import { formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { ActionRow } from "@/components/ActionRow";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { Note } from "@/components/Note";
import { WorkCover } from "@/components/WorkCover";
import { useAssist } from "@/features/assist/useAssist";
import { proposeSplits, type BundleSplit } from "@/services/assistApi";
import type { WorkCollection } from "@/types/collections";

/**
 * この束を分けたほうがよいか、見てもらう。
 *
 * **分けるのは利用者。** ここは案を出すだけで、押しても束は変わらない。
 * 「分ける必要は無い」が返ってくるのも正しい答えで、そのときはそう出す。
 *
 * 束を開くたびに常に見えている必要は無い機能なので、覆いの中に置く。
 * 画面に常駐させていた頃は、案が出ると本題である束の中身が画面の外へ
 * 押し出され、しかも一度出した案をしまう道が無かった。
 */
export function CollectionSplitAssist({
  opened,
  onClose,
  collection,
  onSplit,
}: {
  opened: boolean;
  onClose: () => void;
  collection: WorkCollection;
  /**
   * 選んだ塊で新しい束を作る。位置は一覧の並び順（0 始まり）。
   *
   * 作れたかどうかを返してもらう。作れなかったのに窓を閉じると、**モデルが
   * 出した案ごと消える** — もう一度モデルを呼ぶところからやり直しになる。
   */
  onSplit: (name: string, positions: number[]) => Promise<boolean>;
}) {
  const { engine } = useAssist("collection_split");
  const [splits, setSplits] = useState<BundleSplit[] | null>(null);
  /** いま作っている塊の名前。作成中の重ね押しを止める。 */
  const [creating, setCreating] = useState<string | null>(null);

  const run = useMutation({
    mutationFn: () => {
      if (!engine) return Promise.reject(new Error("AI機能の接続先が設定されていません"));
      return proposeSplits(engine, collection.id);
    },
    onSuccess: setSplits,
  });

  // 「分け方の候補」を選んで開いた窓で、もう一度押させない。閉じたら結果を捨てる ――
  // 前に開いたときの案が、いまの中身の案に見えてしまう。
  const { mutate: propose, reset: resetRun } = run;
  const ready = Boolean(engine);
  useEffect(() => {
    if (opened && ready) propose();
    if (!opened) { setSplits(null); setCreating(null); resetRun(); }
  }, [opened, propose, ready, resetRun]);

  return (
    <Modal opened={opened} onClose={onClose} title="分け方の候補" size="xl">
      <Stack>
        {!engine ? (
          <Note>設定の「AI機能」で接続先とモデルを設定すると、分け方の候補を作れます。</Note>
        ) : run.isPending ? (
          <LoadingState label="題名とタグから、分け方の候補を作っています" />
        ) : run.error ? (
          <ErrorState error={run.error} retry={() => propose()} />
        ) : splits && splits.length === 0 ? (
          <EmptyState icon={Icons.collection} title="分ける必要はなさそうです" description="題名とタグを見た限りでは、一つのコレクションのままで読みやすい中身です。" />
        ) : splits && (
          <>
            {/* 分けるのは利用者。ここは案を出すだけで、押しても元は変わらない。 */}
            <Text size="sm" c="dimmed">作成しても、元の「{collection.name}」はそのまま残ります。</Text>
            {splits.map((split) => (
              <section key={split.name} className="split-proposal" aria-label={split.name}>
                <div className="split-proposal__head">
                  <Text component="h3" fw={700}>{split.name}<Text span size="xs" c="dimmed" fw={400}>{formatNumber(split.positions.length)}作品</Text></Text>
                  <Button
                    variant="default"
                    size="xs"
                    loading={creating === split.name}
                    disabled={creating !== null && creating !== split.name}
                    onClick={async () => {
                      setCreating(split.name);
                      try {
                        // 作れたときだけ閉じる。失敗したら案を残し、もう一度押せるようにする。
                        if (await onSplit(split.name, split.positions)) onClose();
                      } finally {
                        setCreating(null);
                      }
                    }}
                  >
                    コレクションを作成
                  </Button>
                </div>
                {split.reason && <Text size="xs" c="dimmed">{split.reason}</Text>}
                {/* どの作品がこちらへ行くのかを、表紙と題名で全部見せる。割った中身が
                    見えないと、案を比べようがない。 */}
                <ol className="split-proposal__works">
                  {split.positions
                    .map((position) => collection.members[position])
                    .filter((member): member is NonNullable<typeof member> => Boolean(member))
                    .map((member, index) => (
                      <li key={`${member.source}:${member.sourceId}`}>
                        <span className="split-proposal__order">{index + 1}</span>
                        <WorkCover work={member.work ?? { title: member.title, coverUrl: null, source: member.source, sourceId: member.sourceId, authorName: member.authorName }} variant="compact" />
                        <span className="split-proposal__title">{member.title}<Text span size="xs" c="dimmed">{member.authorName}</Text></span>
                        {member.work && member.work.textLength > 0 && <Text size="xs" c="dimmed">{formatNumber(member.work.textLength)}字</Text>}
                      </li>
                    ))}
                </ol>
              </section>
            ))}
            <Text size="xs" c="dimmed">AIが作成しました。内容に誤りや抜けがある場合があります。</Text>
          </>
        )}
        <ActionRow>
          <Button variant="default" onClick={onClose}>閉じる</Button>
          {engine && <Button variant="default" leftSection={<Icons.optimize size={IconSize.action} />} loading={run.isPending} disabled={creating !== null} onClick={() => propose()}>候補を作り直す</Button>}
        </ActionRow>
      </Stack>
    </Modal>
  );
}
