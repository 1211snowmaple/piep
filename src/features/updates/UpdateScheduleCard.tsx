import { useEffect, useRef, useState } from "react";
import { Box, Card, Group, NumberInput, SegmentedControl, Select, Stack, Switch, Text, Title } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { errorMessage } from "@/lib/format";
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
    { value: "all", label: "すべての監視対象（作品の監視も含む）" },
    ...(groups ?? []).map((group) => ({ value: String(group.id), label: `${group.name}（${group.targetIds.length}件）` })),
    // 消えたグループを黙って「すべて」に見せない。選び直すまで、そうと名乗る。
    ...(settings.groupId !== null && groups && !scopeGroup ? [{ value: String(settings.groupId), label: "見つからないグループ" }] : []),
  ];

  return (
    <Card p="lg">
      <Stack gap="md">
        <Box>
          <Title order={3}>自動確認</Title>
          <Text size="sm" c={summaryReady && settings.groupId !== null && !scopeGroup ? "red" : "dimmed"}>{summaryReady ? describeSchedule(settings, scopeGroup?.name ?? null) : "読み込んでいます…"}</Text>
        </Box>

        <Switch
          label="起動時に確認する"
          description="間隔を過ぎていれば、アプリを開いたあと一度だけ実行します"
          checked={settings.onStartup}
          disabled={!loaded || saving}
          onChange={(event) => apply({ onStartup: event.currentTarget.checked })}
        />

        <NumberInput
          label="確認の間隔"
          description="0 で間隔による実行を止めます"
          suffix=" 時間"
          min={0}
          max={336}
          hideControls
          allowDecimal={false}
          allowNegative={false}
          clampBehavior="strict"
          value={settings.intervalHours}
          disabled={!loaded || saving}
          onChange={(value) => apply({ intervalHours: typeof value === "number" ? value : 0 })}
        />

        <Select
          label="確認する範囲"
          description="監視グループを選ぶと、その中の作者・シリーズだけを確認します"
          data={scopeOptions}
          value={settings.groupId === null ? "all" : String(scopeGroup?.id ?? settings.groupId)}
          allowDeselect={false}
          disabled={!loaded || saving}
          onChange={(value) => apply({ groupId: watchGroupSelection(value, groups ?? []) })}
        />

        <Box>
          <Text size="sm" fw={500} mb={6}>確認する内容</Text>
          <SegmentedControl
            fullWidth
            aria-label="確認する内容"
            data={[{ value: "new", label: "新作だけ" }, { value: "full", label: "改稿も" }]}
            value={settings.newWorksOnly ? "new" : "full"}
            disabled={!loaded || saving}
            onChange={(value) => apply({ newWorksOnly: value === "new" })}
          />
          <Text size="xs" c="dimmed" mt={6}>新作だけなら通信が少なく、早く終わります。作品ごとの監視は確認しません。</Text>
        </Box>

        <Box>
          <Text size="sm" fw={500} mb={6}>自動実行の動作</Text>
          <SegmentedControl
            fullWidth
            aria-label="自動実行の動作"
            data={[{ value: "check_only", label: "確認のみ" }, { value: "auto_save", label: "確認して保存" }]}
            value={settings.mode}
            disabled={!loaded || saving}
            onChange={(value) => apply({ mode: value as UpdateScheduleSettings["mode"] })}
          />
        </Box>

        <Switch
          label="保存した作品を監視に追加"
          description="更新確認で保存した作品を、そのまま追いかけます"
          checked={settings.watchSaved}
          disabled={!loaded || saving}
          onChange={(event) => apply({ watchSaved: event.currentTarget.checked })}
        />

        <Switch
          label="結果を通知する"
          description={runtime ? "確認が終わったら、OSの通知でお知らせします" : "デスクトップアプリでのみ動作します"}
          checked={settings.notify}
          disabled={!loaded || saving || !runtime}
          onChange={(event) => apply({ notify: event.currentTarget.checked })}
        />

        <Group gap={6} wrap="nowrap">
          <Text size="xs" c="dimmed">
            自動確認はアプリを開いている間だけ動きます。閉じている間に過ぎた分は、次に開いたときに一度だけ実行されます。
            {leftToServer.length > 0 && `${leftToServer.map((source) => (source === "fanbox" ? "FANBOX" : source)).join(" と ")} はサーバーが毎日確認しているため、この PC では自動確認しません。サーバーにつながらず、予定の時刻から 1 時間過ぎたときは、この PC が代わりに確認します。`}
          </Text>
        </Group>
      </Stack>
    </Card>
  );
}
