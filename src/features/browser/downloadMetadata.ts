/**
 * FANBOX の応答は、投稿を `{ body: post }` のように何重かに包んでいることがある。
 * 外側が投稿そのものでないときだけ解くので、記事の本文の `body` には触らない。
 */
export function normalizeFanboxPostPayload<T>(value: unknown): T {
  let current = value as Record<string, unknown> | null;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || typeof current !== "object" || Array.isArray(current) || current.id != null || current.title != null) break;
    const nested = current.post ?? current.data ?? current.result ?? current.body;
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) break;
    current = nested as Record<string, unknown>;
  }
  return current as T;
}
