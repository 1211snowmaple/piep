import { MoreLink } from "@shared/ui/MoreLink";
import { useRef, useState } from "react";
import { ActionIcon, Button, Loader, Modal, Skeleton, Switch, Text } from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { EmptyState } from "@/components/AsyncState";
import { DangerButton } from "@/components/DangerButton";
import { SettingRow } from "@/components/SettingRow";
import { ServerSourceRows } from "@/components/ServerSourceRows";
import { ServerUpdatePlan } from "@/components/ServerUpdatePlan";
import { SettingsGroup } from "@/features/settings/SettingsParts";
import { formatNumber, dayTime } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { getProvider } from "@/lib/providers";
import { checkResult, latestCheck, nextCheck, nextLabel, planOf, SERVER_UPDATE_SOURCES, type ServerUpdateCheck, type ServerUpdates, type ServerUpdateSettings } from "@/lib/serverUpdates";
import { useEntryState } from "../keepPlace";
import { adminApi, ApiFailure, failureMessage, type AdminStatus } from "../api";
import type { AdminPage } from "../format";
import { LoadFailed, PageHead, showFailure, useStatus } from "../shared";
import { MiniWork } from "./OverviewPage";
import { RequestedSaves } from "./RequestedSaves";
import { useWatches, watchCount } from "./WatchesPage";
import { ProviderGlyph } from "@shared/ui/ProviderMark";

/** はじめに並べる数。全部は「すべて表示」で出す。 */
const SHOWN = 12;

function headline(updates: ServerUpdates | null | undefined): Pick<Parameters<typeof PageHead>[0], "status" | "sub" | "tone" | "icon"> {
  if (updates === undefined) return { status: "状態を確認しています" };
  if (!updates?.available) return { status: "ライブラリを同期すると使えます", sub: "デスクトップ版の「設定 → サーバー」で同期してください", tone: "info" };
  const label = (key: string) => SERVER_UPDATE_SOURCES.find((item) => item.key === key)?.label ?? key;
  const latest = updates.sources.map((source) => ({ source: source.source, check: latestCheck(source) }));
  const running = latest.find(({ check }) => check?.status === "running" || check?.status === "canceling");
  if (running?.check) return { status: `${label(running.source)}・${checkResult(running.check)}`, icon: <Loader size={14} /> };
  if (updates.checking) return { status: "確認を始めています", icon: <Loader size={14} /> };
  const expired = updates.sources.filter((source) => source.connected && source.expired).map((source) => label(source.source));
  if (expired.length > 0) return { status: `${expired.join("・")}の接続の期限が切れています`, sub: "デスクトップ版の「設定 → サーバー」で送り直してください", tone: "bad" };
  if (!updates.sources.some((source) => source.connected)) return { status: "取得元の接続がありません", sub: "デスクトップ版の「設定 → サーバー」で送ってください", tone: "info" };
  if (!updates.enabled) return { status: "自動保存はオフです", sub: "オンにするまで、予定の確認は始まりません", tone: "info" };
  const next = updates.sources.map(nextCheck).filter((at): at is number => at !== null).sort((a, b) => a - b)[0];
  return { status: nextLabel(next ?? null) ?? "確認する予定はありません", tone: "ok" };
}

function SavedWorks({ check, onClose }: { check: ServerUpdateCheck | null; onClose: () => void }) {
  const id = check?.id ?? null;
  const works = useQuery({ queryKey: ["check-works", id], queryFn: () => adminApi.checkWorks(id!), enabled: id !== null });
  return (
    <Modal opened={check !== null} onClose={onClose} centered size="lg" title={check && `${dayTime(check.startedAt)}に保存した作品`}>
      {works.isPending ? <Skeleton height={200} /> : works.isError ? (works.error instanceof ApiFailure && works.error.status === 404 ? <Text className="adm-none">この回の作品の記録は、もう残っていません。</Text> : <LoadFailed query={works} />)
        : works.data.length === 0 ? <Text className="adm-none">保存した作品はありません。</Text>
          : <ul className="adm-works" data-single>{works.data.map((work) => <MiniWork key={`${work.source}-${work.sourceId}`} work={{ ...work, author: work.author ?? "" }} />)}</ul>}
    </Modal>
  );
}

function History() {
  const checks = useQuery({ queryKey: ["checks"], queryFn: adminApi.checks, refetchInterval: 15_000 });
  const [all, setAll] = useEntryState<boolean>("allChecks", false);
  const [opened, setOpened] = useState<ServerUpdateCheck | null>(null);
  const items = checks.data ?? [];
  return (
    <SettingsGroup title="確認の履歴" bare action={items.length > SHOWN && !all ? <MoreLink lead={<Icons.expand size={IconSize.inline} aria-hidden />} onClick={() => setAll(true)}>すべて表示</MoreLink> : undefined}>
      {checks.isPending ? <Skeleton height={240} radius="lg" /> : checks.isError ? <LoadFailed query={checks} /> : items.length === 0
        ? <EmptyState icon={Icons.history} title="まだ確認していません" description="確認が終わるたびに、見つけた作品の数が並びます。" />
        : (
          <table className="adm-table adm-checks" aria-label="確認の履歴">
            <tbody>
              {(all ? items : items.slice(0, SHOWN)).map((check) => {
                const provider = getProvider(check.source);
                const bad = check.status === "auth_required" || check.status === "failed";
                return (
                  <tr key={`${check.startedAt}-${check.source}-${check.newWorksOnly}`}>
                    <td className="adm-time-cell">{dayTime(check.startedAt)}</td>
                    <td className="adm-kind-cell"><span className="adm-kind"><span role="img" aria-label={provider.label}><ProviderGlyph provider={provider.id} /></span>{check.newWorksOnly ? "新作" : "改稿"}</span></td>
                    <td data-tone={bad ? "bad" : check.saved === 0 ? "dim" : undefined}>{checkResult(check)}</td>
                    <td className="adm-end" data-only-wide>{check.totals > 0 && `${formatNumber(check.processed)} / ${formatNumber(check.totals)}件を確認`}</td>
                    <td className="adm-act">{check.saved > 0 && check.id && <ActionIcon size={36} variant="subtle" color="gray" aria-label={`${dayTime(check.startedAt)}に保存した作品を見る`} onClick={() => setOpened(check)}><Icons.next size={IconSize.action} /></ActionIcon>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      <SavedWorks check={opened} onClose={() => setOpened(null)} />
    </SettingsGroup>
  );
}

/** サーバーが行う、監視対象の新作と改稿の確認。 */
export function AutoSavePage({ go }: { go: (page: AdminPage) => void }) {
  const status = useStatus();
  const client = useQueryClient();
  const watches = useWatches();
  const [pending, setPending] = useState<string | null>(null);
  const updates = status.data ? status.data.updates ?? null : undefined;
  const queue = useRef(Promise.resolve());
  const perform = (name: string, action: () => Promise<unknown>) => (queue.current = queue.current.then(() => run(name, action)));
  const run = async (name: string, action: () => Promise<unknown>) => {
    setPending(name);
    try {
      await action();
      await Promise.all(["status", "checks"].map((key) => client.invalidateQueries({ queryKey: [key] })));
    } catch (error) {
      showFailure(error);
    } finally {
      setPending(null);
    }
  };
  /** 続けて押した分は順に送る。送る時の設定に重ね、先に送った変更を戻さない。 */
  const save = (patch: (current: ServerUpdateSettings) => ServerUpdateSettings) => perform("plan", async () => {
    const current = client.getQueryData<AdminStatus>(["status"])?.updates;
    if (current) await adminApi.setUpdates(patch(planOf(current)));
  });
  const usable = Boolean(updates?.available);
  const connected = updates?.sources.some((source) => source.connected && !source.expired) ?? false;
  return (
    <>
      <PageHead
        title="自動保存"
        {...headline(updates)}
        actions={<>
          {updates?.checking
            ? <DangerButton w={128} loading={pending === "run"} onClick={() => void perform("run", adminApi.cancelUpdates)}>中止</DangerButton>
            : <Button w={128} variant="default" leftSection={<Icons.checkNow size={IconSize.menu} />} disabled={!usable || !connected || pending !== null} loading={pending === "run"} onClick={() => void perform("run", () => adminApi.runUpdates(null))}>今すぐ実行</Button>}
          <Switch
            label="自動保存"
            labelPosition="left"
            checked={updates?.enabled ?? false}
            disabled={!usable}
            onChange={(event) => { const enabled = event.currentTarget.checked; void save((current) => ({ ...current, enabled })); }}
          />
        </>}
      />
      <SettingsGroup title="間隔と上限" description="監視している作品・作者・シリーズの新作と改稿を確認し、見つけた作品をサーバーに保存します。「今すぐ実行」は新作だけを確認します。">
        {updates === undefined ? <Skeleton height={220} /> : updates ? <ServerUpdatePlan updates={updates} disabled={!usable} onChange={(settings) => save(({ enabled }) => ({ ...settings, enabled }))} /> : null}
      </SettingsGroup>
      {updates && <SettingsGroup title="取得元">
        <ServerSourceRows
          updates={updates}
          disabled={pending !== null && pending !== "plan"}
          active={pending}
          where={{ share: "接続がありません。デスクトップ版の「設定 → サーバー」で送ってください", renew: "デスクトップ版で接続し直してから、「設定 → サーバー」で送り直してください" }}
          removeNote="もう一度使うには、デスクトップ版から送り直してください。デスクトップ版の接続はそのまま残ります。"
          onRun={(source) => void perform(`run-${source}`, () => adminApi.runUpdates(source))}
          onRemove={(source) => void perform(`credentials-${source}`, () => adminApi.removeCredentials(source))}
        />
      </SettingsGroup>}
      <SettingsGroup title="確認する相手">
        <SettingRow
          label="更新監視"
          description={watches.data ? watchCount(watches.data) : watches.isError ? `一覧を読み込めませんでした。${failureMessage(watches.error)}` : "確認しています"}
          control={watches.isError && !watches.data
            ? <Button variant="default" loading={watches.isFetching} onClick={() => void watches.refetch()}>再試行</Button>
            : <MoreLink aria-label="監視している作者・シリーズをすべて表示" disabled={!watches.data?.length} onClick={() => go("watches")}>すべて表示</MoreLink>}
        />
      </SettingsGroup>
      {usable && <RequestedSaves usable={updates!.sources.filter((source) => source.connected && !source.expired).map((source) => source.source)} />}
      <History />
    </>
  );
}
