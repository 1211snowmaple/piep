import { formatNumber } from "@/lib/format";

/** 索引の状態を、ホームの一行で言うときの言葉。 */
interface SearchIndexNoteInput {
  pendingWorks: number;
  isComplete: boolean;
  semanticIndexedChunks: number;
  semanticPendingWorks: number;
}

/**
 * 索引の様子を一文で言う。
 *
 * **意味索引の遅れを、全文索引の完成度で覆い隠さない。** この行は長らく
 * `isComplete` ひとつで「全文・意味検索は最新です」と書いていたが、その旗が
 * 見ているのは全文索引だけである。意味索引は作るのが桁違いに遅く、GPU と
 * 数百MBのモデルが要るので、まだ一度も作っていない棚もある。
 * 追いついているか知らないものを「最新」と呼ばない。
 *
 * 意味ベクトルが一つも無い棚には何も言わない。作っていないことは異常ではなく、
 * **既定の状態には印を付けない**。
 */
export function searchIndexNote(status: SearchIndexNoteInput | undefined): string {
  if (!status) return "";
  if (!status.isComplete) return `${formatNumber(status.pendingWorks)}件を処理中`;
  if (status.semanticIndexedChunks === 0) return "全文検索は最新です";
  if (status.semanticPendingWorks > 0) {
    return `全文検索は最新です · 意味検索は${formatNumber(status.semanticPendingWorks)}件が未反映`;
  }
  return "全文・意味検索は最新です";
}
