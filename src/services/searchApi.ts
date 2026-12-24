import { invoke } from "@tauri-apps/api/core";
import type {
  SearchRebuildProgress,
  SearchIndexStatus,
} from "@/types/library";

interface SearchRebuildOptions {
  /** まとめて読んで解析する文書数。大きいほど多くのコアが働く。 */
  batchSize?: number;
  /** 意味ベクトルも作る。GPU で加速する部分で、字句の走査よりずっと遅いので、指定した
   * ときだけ。 */
  includeSemantic?: boolean;
}

export async function startSearchRebuildIndex(options: SearchRebuildOptions = {}): Promise<string> {
  const requested = options.batchSize ?? 64;
  const batchSize = Number.isFinite(requested) ? Math.min(512, Math.max(8, Math.trunc(requested))) : 64;
  return invoke<string>("search_rebuild_index", {
    jobOptions: {
      batchSize,
      ...(options.includeSemantic === undefined ? {} : { includeSemantic: options.includeSemantic }),
    },
  });
}

export async function setSemanticSearchEnabled(enabled: boolean): Promise<SearchIndexStatus> {
  return invoke<SearchIndexStatus>("search_set_semantic_enabled", { enabled });
}

export async function cancelSearchRebuildIndex(jobId: string): Promise<void> {
  return invoke<void>("search_cancel_rebuild_index", { jobId });
}

export type { SearchRebuildProgress };
