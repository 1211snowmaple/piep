import type { ServerUpdates } from "@/lib/serverUpdates";
import { serverRemoteStatus, serverStatus } from "@/services/serverApi";
import { store } from "@/store";

/** サーバーの自動保存について、最後に見えた様子。つながらないときに、代わりに確かめるかを決める。 */
interface SeenUpdates {
  url: string;
  /** 確かめている取得元と、次に新作を確かめる時刻（UNIX 時刻のミリ秒）。 */
  sources: { source: string; next: number }[];
}

const SEEN_KEY = "server_updates_seen";
/** 予定からこれだけ過ぎてもつながらなければ、代わりに確かめる。 */
const GRACE_MS = 60 * 60_000;

/** サーバーが新作を確かめている取得元。接続の期限が切れたものは、渡し直すまで数えない。 */
function handledSources(updates: ServerUpdates | undefined): SeenUpdates["sources"] {
  if (!updates?.available || !updates.enabled) return [];
  return updates.sources.flatMap((source) => source.connected && source.nextNewWorks !== null && !source.expired
    ? [{ source: source.source, next: source.nextNewWorks }] : []);
}

/**
 * サーバーに任せて、この PC では確かめない取得元。
 *
 * つながらないときは、次の予定を過ぎるまでの間だけ任せる。
 */
export async function sourcesLeftToServer(now = Date.now()): Promise<string[]> {
  const url = (await serverStatus()).remote?.url;
  if (!url) return [];
  let updates: ServerUpdates | undefined;
  try {
    updates = (await serverRemoteStatus()).updates;
  } catch {
    const seen = await store.get<SeenUpdates>(SEEN_KEY);
    if (seen?.url !== url) return [];
    return seen.sources.filter(({ next }) => now < next + GRACE_MS).map(({ source }) => source);
  }
  const sources = handledSources(updates);
  await store.set(SEEN_KEY, { url, sources } satisfies SeenUpdates);
  await store.save();
  return sources.map(({ source }) => source);
}
