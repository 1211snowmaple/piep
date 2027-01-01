import { useState } from "react";
import { Button, Popover, Text, UnstyledButton } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useAppNavigate } from "@/app/router";
import { isUpdateJobActive, useUpdateJobSummaries } from "@/features/updates/updateJobs";
import { formatFreshness, formatNumber } from "@/lib/format";
import { Icons, SHELF_ICON, IconSize, type LucideIcon } from "@/lib/icons";
import { getConnectionStatus, type ConnectionStatus } from "@/services/authApi";
import { serverStatus, type DesktopServerStatus } from "@/services/serverApi";
import { shelfSearchIndexStatus } from "@/services/shelfHealthApi";
import { countSavedDeferredUpdateCandidatesCommand } from "@/services/updateJobApi";
import type { SearchIndexStatus } from "@/types/library";
import { PROVIDER_BRANDS } from "@shared/brand/providers";
import { searchIndexNote } from "./searchIndexNote";

export interface StatusRow {
  id: string;
  icon: LucideIcon;
  label: string;
  note: string;
  /** 利用者が直すまで続く困りごとか。 */
  problem?: boolean;
  action?: { label: string; run: () => void };
}

interface Read<T> { data: T | undefined; failed: boolean; retry: () => void }

function accountRow({ data, failed, retry }: Read<ConnectionStatus>, open: () => void): StatusRow {
  const row = { id: "accounts", icon: Icons.person, label: "アカウント" };
  if (failed) return { ...row, note: "接続の状態を確認できませんでした", problem: true, action: { label: "再確認", run: retry } };
  if (!data) return { ...row, note: "確認しています" };
  const unreadable = data.unreadable ?? [];
  const note = (["pixiv", "fanbox"] as const)
    .map((source) => `${PROVIDER_BRANDS[source].label} ${unreadable.includes(source) ? "読み込めません" : data[source] ? "接続済み" : "未接続"}`)
    .join("・");
  const missing = !data.pixiv || !data.fanbox || unreadable.length > 0;
  return { ...row, note, problem: unreadable.length > 0 || (!data.pixiv && !data.fanbox), action: missing ? { label: "設定", run: open } : undefined };
}

function serverRow({ data, failed, retry }: Read<DesktopServerStatus>, open: () => void): StatusRow | null {
  const row = { id: "server", icon: Icons.server, label: "サーバー" };
  if (failed) return { ...row, note: "状態を確認できませんでした", problem: true, action: { label: "再確認", run: retry } };
  // つないでいないのは普通の使い方なので、行を出さない。
  if (!data || (!data.remote && !data.connectionIssue)) return null;
  const action = { label: "設定", run: open };
  if (data.connectionIssue) return { ...row, note: "接続の設定を読み込めません", problem: true, action };
  if (data.send.running) return { ...row, note: "同期しています" };
  if (data.lastSend.error) return { ...row, note: `同期できませんでした：${data.lastSend.error}`, problem: true, action };
  if (data.lastReceived.error) return { ...row, note: `受け取れませんでした：${data.lastReceived.error}`, problem: true, action };
  const sent = data.lastSend.finishedAt ? `前回の同期 ${formatFreshness(data.lastSend.finishedAt)}` : "まだ同期していません";
  return { ...row, note: data.hasUnsentChanges ? `同期していない変更があります・${sent}` : sent, action: data.hasUnsentChanges ? action : undefined };
}

function indexRow({ data, failed, retry }: Read<SearchIndexStatus>): StatusRow {
  const row = { id: "index", icon: Icons.search, label: "検索データ" };
  if (failed) return { ...row, note: "状態を確認できませんでした", problem: true, action: { label: "再確認", run: retry } };
  if (!data) return { ...row, note: "確認しています" };
  const progress = data.isComplete || !data.totalWorks ? "" : `${Math.floor(data.indexedWorks / data.totalWorks * 100)}%・`;
  return { ...row, note: `${progress}${searchIndexNote(data)}` };
}

/** 状態の行。困りごとを先に並べ、残りは決まった順のままにする。 */
export function statusRows(rows: (StatusRow | null)[]): StatusRow[] {
  const shown = rows.filter((row) => row !== null);
  return [...shown.filter((row) => row.problem), ...shown.filter((row) => !row.problem)];
}

/** ホームの右上の状態。普段は一行だけで、押すと内訳を出す。 */
export function HomeStatus() {
  const navigate = useAppNavigate();
  const [opened, setOpened] = useState(false);
  const jobs = useUpdateJobSummaries();
  const auth = useQuery({ queryKey: ["auth-status"], queryFn: getConnectionStatus });
  const server = useQuery({ queryKey: ["server-status"], queryFn: serverStatus });
  const index = useQuery({ queryKey: ["search-index-status"], queryFn: shelfSearchIndexStatus });
  const attention = useQuery({ queryKey: ["deferred-candidate-count"], queryFn: countSavedDeferredUpdateCandidatesCommand, staleTime: 30_000 });

  const go = (path: string) => { setOpened(false); navigate(path); };
  const read = <T,>(query: { data: T | undefined; isError: boolean; refetch: () => unknown }): Read<T> =>
    ({ data: query.data, failed: query.isError, retry: () => void query.refetch() });
  const active = jobs.find((job) => isUpdateJobActive(job.status));
  const stopped = jobs.find((job) => job.status === "auth_required");
  // 作品を保存しただけの処理は、新作や改稿を確かめたことにならない。
  const last = jobs.find((job) => job.finishedAt && job.mode !== "save");
  const rows = statusRows([
    accountRow(read(auth), () => go("/settings")),
    {
      id: "updates",
      icon: Icons.updates,
      label: "新作・改稿",
      note: active ? `確認しています ${formatNumber(active.processed)} / ${formatNumber(active.totals)}`
        : stopped ? "ログインが切れて止まっています"
          : last ? `前回の確認 ${formatFreshness(last.finishedAt)}` : "まだ確認していません",
      problem: !active && Boolean(stopped),
      action: { label: "見る", run: () => go("/updates") },
    },
    serverRow(read(server), () => go("/settings?section=server")),
    indexRow(read(index)),
    attention.data ? { id: "attention", icon: SHELF_ICON.attention, label: "要確認", note: `${formatNumber(attention.data)}作品`, action: { label: "見る", run: () => go("/library?acquisition=attention") } } : null,
  ]);
  const problems = rows.filter((row) => row.problem);
  const checking = !auth.data && !auth.isError;
  const summary = problems.length > 0 ? `問題 ${problems.length}件` : checking ? "確認しています" : "問題なし";
  const Icon = problems.length > 0 ? Icons.notice : checking ? Icons.pending : Icons.confirm;
  const aside = problems[0]?.label ?? rows.find((row) => row.id === "updates")?.note;
  return (
    <Popover opened={opened} onChange={setOpened} position="bottom-end" width={440} shadow="lg" trapFocus>
      <Popover.Target>
        <UnstyledButton className="home-status" data-problem={problems.length > 0 || undefined} aria-expanded={opened} aria-label={`状態：${summary}`} onClick={() => setOpened((current) => !current)}>
          <Icon size={IconSize.nav} aria-hidden />
          <b>{summary}</b>
          <span>{aside}</span>
          <Icons.expand size={IconSize.menu} aria-hidden />
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown p={0}>
        <ul className="home-status__rows">
          {rows.map((row) => (
            <li key={row.id} data-problem={row.problem || undefined}>
              {row.problem ? <Icons.notice size={IconSize.nav} aria-hidden /> : <row.icon size={IconSize.nav} aria-hidden />}
              <div><Text fw={650} size="sm">{row.label}</Text><Text size="xs">{row.note}</Text></div>
              {row.action && <Button variant="default" size="xs" aria-label={`${row.label}：${row.action.label}`} onClick={row.action.run}>{row.action.label}</Button>}
            </li>
          ))}
        </ul>
      </Popover.Dropdown>
    </Popover>
  );
}
