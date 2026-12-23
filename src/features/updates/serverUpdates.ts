import { serverRemoteStatus, serverStatus, type RemoteServerUpdates } from "@/services/serverApi";
import { store } from "@/store";

/** サーバーの定期保存について、最後に見えた様子。つながらないときに、代わりに確かめるかを決める。 */
interface SeenUpdates {
  url: string;
  time: string;
  sources: string[];
  /** サーバーが最後に確かめた日。 */
  day: string | null;
}

const SEEN_KEY = "server_updates_seen";
/** 予定からこれだけ過ぎてもつながらなければ、代わりに確かめる。 */
const GRACE_MS = 60 * 60_000;

/** サーバーが確かめている取得元。接続の期限が切れたものは、渡し直すまで数えない。 */
function handledSources(updates: RemoteServerUpdates | undefined): string[] {
  if (!updates?.available || !updates.enabled) return [];
  const expired = new Set(updates.lastRun?.runs.filter((run) => run.status === "auth_required").map((run) => run.source));
  return updates.credentials.filter((source) => !expired.has(source));
}

/** 済んでいるはずの、いちばん新しい予定の日（`2026-12-23`）。 */
export function lastPlannedDay(time: string, now: number): string {
  const [hour, minute] = time.split(":").map(Number);
  const day = new Date(now);
  day.setHours(hour, minute, 0, 0);
  if (now < day.getTime() + GRACE_MS) day.setDate(day.getDate() - 1);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

/**
 * サーバーに任せて、この PC では確かめない取得元。
 *
 * つながらないときは、済んでいるはずの予定をサーバーが行ったと分かっている間だけ任せる。
 */
export async function sourcesLeftToServer(now = Date.now()): Promise<string[]> {
  const url = (await serverStatus()).remote?.url;
  if (!url) return [];
  let updates: RemoteServerUpdates | undefined;
  try {
    updates = (await serverRemoteStatus()).updates;
  } catch {
    const seen = await store.get<SeenUpdates>(SEEN_KEY);
    if (seen?.url !== url || !seen.day) return [];
    return seen.day >= lastPlannedDay(seen.time, now) ? seen.sources : [];
  }
  const sources = handledSources(updates);
  const seen: SeenUpdates = { url, time: updates?.time ?? "", sources, day: updates?.lastRun?.day ?? null };
  await store.set(SEEN_KEY, seen);
  await store.save();
  return sources;
}
