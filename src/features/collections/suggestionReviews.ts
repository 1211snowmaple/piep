import { saveCollectionSuggestionReview } from "@/services/collectionApi";
import type { SuggestionDraft } from "@/types/collections";

interface Review { held: boolean; draft: SuggestionDraft | null }

const waiting = new Map<string, Review>();
let writing: Promise<void> | null = null;

async function writeAll(onError: (error: unknown) => void): Promise<void> {
  for (let entry = waiting.entries().next(); !entry.done; entry = waiting.entries().next()) {
    const [id, review] = entry.value;
    waiting.delete(id);
    try {
      await saveCollectionSuggestionReview(id, review.held, review.draft);
    } catch (error) {
      onError(error);
    }
  }
}

/** 確認の途中の状態を残す。一件ずつ書き、書いている間の続けての変更は最後の一つだけ書く。 */
export function saveReview(id: string, review: Review, onError: (error: unknown) => void): void {
  waiting.set(id, review);
  writing ??= writeAll(onError).finally(() => { writing = null; });
}

/** 書きかけが無くなるまで待つ。候補を片付ける前・探し直す前・決める前に呼ぶ。 */
export async function settleReviews(): Promise<void> {
  while (writing) await writing;
}
