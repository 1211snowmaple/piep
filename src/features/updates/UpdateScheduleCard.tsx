import { useEffect, useRef, useState } from "react";
import { NumberInput, SegmentedControl, Select, Switch, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { SettingRow, SettingRows } from "@/components/SettingRow";
import { errorMessage } from "@/lib/format";
import { providers } from "@/lib/providers";
import { isTauriRuntime } from "@/services/dbApi";
import {
  describeSchedule,
  loadSchedule,
  saveSchedule,
  updateScheduleDefaults,
  type UpdateScheduleSettings,
} from "@/features/updates/updateSchedule";
import { sourcesLeftToServer } from "@/features/updates/serverUpdates";
import type { WatchGroup } from "@/types/library";
import { watchGroupSelection } from "@/lib/watchIdentity";

/**
 * 自動確認の条件は操作するたびに保存する。変更の反映に別の操作を要しないようにする。
 *
 * `groups` は範囲に選べる監視グループ。読み込み中は undefined。
 */
export function UpdateScheduleCard({ onChanged, groups }: { onChanged?: () => void; groups?: WatchGroup[] } = {}) {
  const runtime = isTauriRuntime();
  const [settings, setSettings] = useState<UpdateScheduleSettings>(updateScheduleDefaults);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [leftToServer, setLeftToServer] = useState<string[]>([]);
  const savingRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void loadSchedule().then((stored) => {
      if (!cancelled) {
        setSettings(stored);
        setLoaded(true);
      }
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!runtime) return undefined;
    let cancelled = false;
    void sourcesLeftToServer()
      .then((sources) => { if (!cancelled) setLeftToServer(sources); })
      // 案内だけなので、サーバーの様子が分からなければ出さない。
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [runtime]);

  const apply = (change: Partial<UpdateScheduleSettings>) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    const next = { ...settings, ...change };
    void saveSchedule(next)
      .then(() => {
        setSettings(next);
        onChanged?.();
      })
      .catch((error) => {
        notifications.show({ color: "red", title: "設定を保存できません", message: errorMessage(error) });
      })
      .finally(() => {
        savingRef.current = false;
        setSaving(false);
      });
  };

  const scopeGroup = settings.groupId === null ? null : groups?.find((group) => group.id === settings.groupId) ?? null;
  // グループが読めるまでは、範囲の名前を決められない。
  const summaryReady = loaded && (settings.groupId === null || groups !== undefined);
  const scopeOptions = [
    { value: "all", label: "すべての監視対象" },
    ...(groups ?? []).map((group) => ({ value: String(group.id), label: `${group.name}（${group.targetIds.length}件）` })),
    // 消えたグループを黙って「すべて」に見せない。選び直すまで、そうと名乗る。
    ...(settings.groupId !== null && groups && !scopeGroup ? [{ value: String(settings.groupId), label: "見つからないグループ" }] : []),
  ];

  const disabled = !loaded || saving;
  const missingGroup = summaryReady && settings.groupId !== null && !scopeGroup;
  const servers = leftToServer.map((source) => providers[source as keyof typeof providers]?.label ?? source).join("と");
  return (
    <div className="update-schedule">
      <Text size="sm" fw={600} c={missingGroup ? "red" : undefined}>{summaryReady ? describeSchedule(settings, scopeGroup?.name ?? null) : "設定を読み込んでいます"}</Text>
      <Text size="sm" c="dimmed">アプリを開いている間だけ確認します。閉じている間に過ぎた分は、次に開いたときに一度だけ確認します。</Text>
      {servers && <Text size="sm" c="dimmed">{servers}はサーバーが確認しています。予定の時刻から1時間過ぎてもサーバーに接続できない時は、このPCで確認します。</Text>}
      <SettingRows label="自動確認の設定">
        <SettingRow
          label="起動時に確認"
          description="確認の間隔を過ぎていれば、起動した後に一度だけ確認します"
          descriptionId="schedule-startup"
          control={<Switch aria-label="起動時に確認" aria-describedby="schedule-startup" checked={settings.onStartup} disabled={disabled} onChange={(event) => apply({ onStartup: event.currentTarget.checked })} />}
        />
        <SettingRow
          label="確認の間隔"
          description="0にすると、間隔をおいた確認をしません"
          descriptionId="schedule-interval"
          control={<NumberInput w={120} aria-label="確認の間隔" aria-describedby="schedule-interval" suffix=" 時間" min={0} max={336} hideControls allowDecimal={false} allowNegative={false} clampBehavior="strict" styles={{ input: { textAlign: "right" } }} value={settings.intervalHours} disabled={disabled} onChange={(value) => apply({ intervalHours: typeof value === "number" ? value : 0 })} />}
        />
        <SettingRow
          label="対象"
          description="「すべて」には作品の監視も入ります。グループを選ぶと、その中の作者・シリーズだけを確認します"
          descriptionId="schedule-scope"
          control={<Select w={250} aria-label="確認する対象" aria-describedby="schedule-scope" data={scopeOptions} value={settings.groupId === null ? "all" : String(scopeGroup?.id ?? settings.groupId)} allowDeselect={false} disabled={disabled} onChange={(value) => apply({ groupId: watchGroupSelection(value, groups ?? []) })} />}
        />
        <SettingRow
          label="内容"
          description="「新作だけ」は通信が少なく、早く終わります。作品ごとの監視は確認しません"
          descriptionId="schedule-depth"
          control={<SegmentedControl aria-label="確認する内容" aria-describedby="schedule-depth" data={[{ value: "new", label: "新作だけ" }, { value: "full", label: "改稿も" }]} value={settings.newWorksOnly ? "new" : "full"} disabled={disabled} onChange={(value) => apply({ newWorksOnly: value === "new" })} />}
        />
        <SettingRow
          label="見つけた作品"
          control={<SegmentedControl aria-label="見つけた作品" data={[{ value: "check_only", label: "確認のみ" }, { value: "auto_save", label: "確認して保存" }]} value={settings.mode} disabled={disabled} onChange={(value) => apply({ mode: value as UpdateScheduleSettings["mode"] })} />}
        />
        <SettingRow
          label="保存した作品を監視対象に追加"
          description="見つけて保存した作品の改稿も確認します"
          descriptionId="schedule-watch"
          control={<Switch aria-label="保存した作品を監視対象に追加" aria-describedby="schedule-watch" checked={settings.watchSaved} disabled={disabled} onChange={(event) => apply({ watchSaved: event.currentTarget.checked })} />}
        />
        <SettingRow
          label="結果を通知"
          description={runtime ? "確認が終わると、OSの通知でお知らせします" : "デスクトップアプリで使えます"}
          descriptionId="schedule-notify"
          control={<Switch aria-label="結果を通知" aria-describedby="schedule-notify" checked={settings.notify} disabled={disabled || !runtime} onChange={(event) => apply({ notify: event.currentTarget.checked })} />}
        />
      </SettingRows>
    </div>
  );
}
