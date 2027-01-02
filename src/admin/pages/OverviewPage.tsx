import { MoreLink } from "@shared/ui/MoreLink";
import { useState, type ReactNode } from "react";
import { Button, Skeleton, Text } from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DangerButton } from "@/components/DangerButton";
import { ScreenNotice } from "@/components/ScreenNotice";
import { SettingRow } from "@/components/SettingRow";
import { WorkCover } from "@/components/WorkCover";
import { SettingsGroup } from "@/features/settings/SettingsParts";
import { formatNumber, formatDateNumeric, dayTime } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { getProvider } from "@/lib/providers";
import { backupProblems, backupState, nextBackup, type ServerBackupList } from "@/lib/serverBackup";
import { nextCheck, nextLabel, SERVER_UPDATE_SOURCES, sourceState } from "@/lib/serverUpdates";
import { adminApi, type AdminStatus, type RecentWork, type Storage } from "../api";
import { bytes, CERTIFICATE_WARNING_MS, endless, findIssues, isNewer, LOW_FREE_BYTES, lowBackupSpace, shipmentLabel, stampWithOffset, windowLabel, type AdminPage } from "../format";
import { LoadFailed, PageHead, showFailure, useStatus } from "../shared";
import { ProviderGlyph } from "@shared/ui/ProviderMark";

const SHARE_HELP = {
  share: "接続がサーバーにありません。デスクトップ版の「設定 → サーバー」で送れます",
  renew: "デスクトップ版の「設定 → サーバー」で送り直してください",
};

function headline(data: AdminStatus | undefined, issues: number): Pick<Parameters<typeof PageHead>[0], "status" | "sub" | "tone" | "icon"> {
  if (!data) return { status: "状態を確認しています" };
  if (issues > 0) return { status: `問題が${issues}件あります`, tone: "bad" };
  if (!data.shelf) return { status: "ライブラリを同期してください", sub: "デスクトップ版の「設定 → サーバー」で同期すると始まります", tone: "info" };
  // 直す所は無くても、まだ一度も作っていなければ「何もしなくてよい」とは言わない。
  if (data.backup && !data.backup.lastAt && !data.backup.stoppedAt && !data.backup.running) return { status: "まだバックアップしていません", tone: "info" };
  return { status: "問題はありません", tone: "ok" };
}

/** 新しいバージョンがあり、飛ばしていないか。 */
export function freshVersion({ update, version }: AdminStatus): string | null {
  return update?.latest && isNewer(update.latest, version) && !update.skipped.includes(update.latest) ? update.latest : null;
}

function StateRows({ data, storage, folder, go }: { data: AdminStatus; storage: Storage | undefined; folder: ServerBackupList | undefined; go: (page: AdminPage) => void }) {
  const client = useQueryClient();
  const [active, setActive] = useState<string | null>(null);
  const { shelf, shipment, updates, backup, update } = data;
  const perform = async (name: string, action: () => Promise<unknown>) => {
    setActive(name);
    try {
      await action();
      await client.invalidateQueries({ queryKey: ["status"] });
    } catch (error) {
      showFailure(error);
    } finally {
      setActive(null);
    }
  };
  const act = (name: string, label: string, text: string, action: () => Promise<unknown>, disabled = false) => (
    <Button variant="default" aria-label={label} loading={active === name} disabled={disabled || active !== null} onClick={() => void perform(name, action)}>{text}</Button>
  );
  const bad = (text: string): ReactNode => <span className="settings-error">{text}</span>;
  const sync = shipment && shipment.state !== "idle"
    ? shipment.state === "failed" ? bad(shipment.error ?? shipmentLabel(shipment)) : shipmentLabel(shipment)
    : data.syncedAt ? `${dayTime(data.syncedAt)}に同期しました` : shelf ? "同期済みです" : "まだ同期していません";
  const problems = backup ? backupProblems(backup) : [];
  const lowSpace = (typeof storage?.freeBytes === "number" && storage.freeBytes < LOW_FREE_BYTES) || folder?.unreachable || lowBackupSpace(folder) !== null;
  const next = backup ? nextBackup(backup) : null;
  const fresh = freshVersion(data);
  return (
    <div className="setting-rows adm-state" role="group" aria-label="サーバーの状態">
      <SettingRow icon={<Icons.sync size={IconSize.nav} />} label="ライブラリの同期" description={sync} control={shipment?.state === "ready" && !shipment.restarting ? <Button variant="default" onClick={() => go("library")}>確認する</Button> : undefined} />
      {SERVER_UPDATE_SOURCES.map(({ key, label }) => {
        const provider = getProvider(key);
        const source = updates?.sources.find((item) => item.source === key);
        const state = sourceState(source, SHARE_HELP);
        const usable = source?.connected && !source.expired && updates?.available;
        return (
          <SettingRow
            key={key}
            icon={<ProviderGlyph provider={provider.id} />}
            label={`${label}の自動保存`}
            description={state.bad ? bad(state.text) : state.text}
            aside={!usable ? undefined : updates?.enabled ? nextLabel(nextCheck(source)) ?? undefined : "オフ"}
            control={usable ? act(`run-${key}`, `${label}の新作を今すぐ確認して保存`, "今すぐ実行", () => adminApi.runUpdates(key), updates?.checking) : undefined}
          />
        );
      })}
      <SettingRow
        icon={<Icons.database size={IconSize.nav} />}
        label="バックアップ"
        description={!backup ? "ライブラリを同期すると作成できます" : problems.length > 0 ? bad(problems.join("。")) : backupState(backup)}
        aside={next ? next <= new Date() ? "まもなく始めます" : `次回 ${dayTime(next)}` : backup && !backup.enabled ? "自動のバックアップはオフ" : undefined}
        control={!backup ? undefined : backup.failed && lowSpace
          ? <Button onClick={() => go("library")}>保存先を変更</Button>
          : backup.running
          ? <DangerButton aria-label="バックアップを中止" loading={active === "backup" || backup.stopping} disabled={active !== null} onClick={() => void perform("backup", adminApi.cancelBackUp)}>中止</DangerButton>
          : act("backup", "バックアップを今すぐ作成", "今すぐ作成", adminApi.backUp)}
      />
      <SettingRow
        icon={<Icons.appUpdate size={IconSize.nav} />}
        label="サーバーの更新"
        description={!update ? `この画面からは更新できません・${data.version}`
          : update.lastError ? bad(update.lastError)
            : fresh ? `${fresh}に更新できます・今は${data.version}` : `最新です・${data.version}`}
        aside={fresh && update?.auto ? `${windowLabel(update.window)}に更新します` : undefined}
        control={!update ? undefined : fresh
          ? act("update", "サーバーを今すぐ更新", "今すぐ更新", adminApi.applyUpdate, update.phase.state === "applying")
          : act("check", "サーバーの更新を確認", "更新を確認", adminApi.checkUpdate, update.phase.state === "checking")}
      />
    </div>
  );
}

function Stat({ label, value, bad = false }: { label: string; value: ReactNode; bad?: boolean }) {
  return <div><dt>{label}</dt><dd data-tone={bad ? "bad" : undefined}>{value ?? <Skeleton height={20} width={72} />}</dd></div>;
}

export function MiniWork({ work, end }: { work: Pick<RecentWork, "source" | "sourceId" | "title" | "author"> & { id?: string; hasCover?: boolean }; end?: ReactNode }) {
  const provider = getProvider(work.source);
  const coverUrl = work.id && work.hasCover ? `/api/admin/works/${work.id}/cover` : null;
  return (
    <li className="adm-work">
      <WorkCover variant="compact" work={{ source: work.source, sourceId: work.sourceId, title: work.title, authorName: work.author, coverUrl }} />
      <div className="adm-work__copy">
        <b title={work.title}>{work.title}</b>
        <span><span>{work.author || "作者不明"}</span><span className="adm-work__source" role="img" aria-label={provider.label}><ProviderGlyph provider={provider.id} /></span></span>
      </div>
      {end && <span className="adm-work__end">{end}</span>}
    </li>
  );
}

export function OverviewPage({ go }: { go: (page: AdminPage) => void }) {
  const status = useStatus();
  const storage = useQuery({ queryKey: ["storage"], queryFn: adminApi.storage, staleTime: 60_000 });
  const records = useQuery({ queryKey: ["audit", "recent"], queryFn: () => adminApi.audit(null, false, null), refetchInterval: 30_000 });
  const works = useQuery({ queryKey: ["recent-works"], queryFn: adminApi.recentWorks, refetchInterval: 60_000 });
  const data = status.data;
  const folder = useQuery({ queryKey: ["backups"], queryFn: adminApi.backups, staleTime: 60_000, enabled: Boolean(data?.backup) });
  const issues = data ? findIssues(data, storage.data, folder.data) : [];
  const certificate = data?.certificate;
  const free = storage.data?.freeBytes;
  const unknown = storage.isError ? "不明" : undefined;
  const used = storage.data && storage.data.contentBytes + storage.data.databaseBytes + storage.data.indexBytes;
  return (
    <>
      <PageHead title="概要" {...headline(data, issues.length)} />
      {issues.filter((issue) => !issue.shown).map((issue) => (
        <ScreenNotice key={issue.message} tone="warning" title={issue.message} actions={issue.page !== "overview" && <Button size="xs" variant="default" aria-label={`開く：${issue.message}`} onClick={() => go(issue.page)}>開く</Button>} />
      ))}
      {data ? <StateRows data={data} storage={storage.data} folder={folder.data} go={go} /> : <Skeleton height={300} radius="lg" className="adm-state" />}
      <dl className="adm-stats" aria-label="サーバーの数字">
        <Stat label="ライブラリ" value={data && (data.shelf ? `${formatNumber(Number(data.shelf.works))}作品` : "未同期")} />
        <Stat label="使用容量" value={used === undefined ? unknown : bytes(used)} />
        <Stat label="空き容量" value={storage.data ? bytes(free) : unknown} bad={typeof free === "number" && free < LOW_FREE_BYTES} />
        <Stat label="端末" value={data && `${data.devices.length}台`} />
        <Stat
          label="証明書の期限"
          value={data && (certificate && endless(certificate.expiresAt) ? "期限なし" : certificate ? <time dateTime={certificate.expiresAt} title={stampWithOffset(new Date(certificate.expiresAt))}>{formatDateNumeric(certificate.expiresAt)}</time> : "使っていません")}
          bad={certificate ? Date.parse(certificate.expiresAt) - Date.now() < CERTIFICATE_WARNING_MS : false}
        />
      </dl>
      <SettingsGroup title="最近保存した作品" bare>
        {works.isPending ? <Skeleton height={200} radius="lg" /> : (works.data ?? []).length === 0
          ? works.isError ? <LoadFailed query={works} /> : <Text className="adm-none">自動保存や同期で入った作品が、ここに並びます。</Text>
          : <ul className="adm-works">{(works.data ?? []).map((work) => <MiniWork key={work.id} work={work} end={dayTime(work.savedAt)} />)}</ul>}
      </SettingsGroup>
      <SettingsGroup title="最近の記録" bare action={<MoreLink aria-label="最近の記録をすべて表示" onClick={() => go("records")}>すべて表示</MoreLink>}>
        {records.isPending ? <Skeleton height={160} radius="lg" /> : (records.data ?? []).length === 0 ? records.isError ? <LoadFailed query={records} /> : <Text className="adm-none">まだ何もありません。</Text> : (
          <table className="adm-table" aria-label="最近の記録">
            <tbody>
              {(records.data ?? []).slice(0, 6).map((entry) => (
                <tr key={entry.id}>
                  <td className="adm-time-cell">{dayTime(entry.at)}</td>
                  <td data-tone={entry.ok ? undefined : "bad"}>{entry.action}{!entry.ok && "（失敗）"}<small data-only-narrow>{entry.actor}</small></td>
                  <td className="adm-end" data-only-wide>{entry.actor}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </SettingsGroup>
    </>
  );
}
