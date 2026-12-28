import { useEffect, useState } from "react";
import { Button, Group, NumberInput, Stack, Switch, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQueryClient } from "@tanstack/react-query";
import { backupProblems, backupState, type ServerBackup, type ServerBackupSettings } from "@/lib/serverBackup";
import { adminApi } from "../api";
import { Card, showFailure, TimeField } from "../shared";

/** 配信中のライブラリの、毎日のバックアップ。作った後に動かすコマンドは server.toml でだけ決める。 */
export function BackupCard({ backup }: { backup: ServerBackup }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<{ time: string; keep: number | string; weekly: number | string }>(backup);
  const [pending, setPending] = useState<"save" | "now" | null>(null);
  // 15 秒ごとの読み直しで書きかけを消さないよう、値が変わったときだけ入れ直す。
  const { enabled, time, keep, weekly } = backup;
  useEffect(() => setDraft({ time, keep, weekly }), [time, keep, weekly]);

  const run = async (name: "save" | "now", action: () => Promise<unknown>, done: string) => {
    setPending(name);
    try {
      await action();
      notifications.show({ message: done });
      await client.invalidateQueries({ queryKey: ["status"] });
    } catch (error) {
      showFailure(error);
    } finally {
      setPending(null);
    }
  };
  const save = (next: ServerBackupSettings, done: string) => run("save", () => adminApi.setBackupSettings(next), done);
  const complete = draft.time !== "" && draft.keep !== "" && draft.weekly !== "";
  const dirty = draft.time !== time || draft.keep !== keep || draft.weekly !== weekly;

  return (
    <Card
      title="毎日のバックアップ"
      side={(
        <Switch
          aria-label="毎日バックアップする"
          checked={enabled}
          disabled={pending !== null}
          onChange={(event) => {
            const on = event.currentTarget.checked;
            void save({ enabled: on, time, keep, weekly }, on ? "毎日のバックアップを入れました" : "毎日のバックアップを切りました");
          }}
        />
      )}
    >
      <Stack gap="md">
        <Text c="dimmed">
          {enabled ? `配信中のライブラリを、サーバーの時計で毎日 ${time} に写します。` : "毎日は作りません。押したときだけ作ります。"}
        </Text>
        <form onSubmit={(event) => {
          event.preventDefault();
          void save({ enabled, time: draft.time, keep: Number(draft.keep), weekly: Number(draft.weekly) }, "バックアップの設定を変えました");
        }}>
          <Group gap="sm" align="flex-end">
            <TimeField label="始める時刻" disabled={!enabled} value={draft.time} onChange={(value) => setDraft((current) => ({ ...current, time: value }))} />
            <NumberInput label="日ごとに残す数" w={150} min={1} max={30} clampBehavior="strict" allowDecimal={false} suffix=" 日分" value={draft.keep} onChange={(value) => setDraft((current) => ({ ...current, keep: value }))} />
            <NumberInput label="週ごとに残す数" w={150} min={0} max={52} clampBehavior="strict" allowDecimal={false} suffix=" 週分" value={draft.weekly} onChange={(value) => setDraft((current) => ({ ...current, weekly: value }))} />
            <Button type="submit" variant="default" loading={pending === "save"} disabled={!dirty || !complete || pending !== null}>保存</Button>
          </Group>
        </form>
        <Text size="sm" c="dimmed">数を減らすと、次のバックアップのあとに古いものから消えます。バックアップは同じドライブに置きます。</Text>
        <div className="adm-card-row">
          <div>
            <Text role="status">{backupState(backup)}</Text>
            {backupProblems(backup).map((problem) => <Text key={problem} size="sm" mt={4} c="red">{problem}</Text>)}
          </div>
          <Button variant="default" style={{ flex: "none" }} disabled={backup.running || pending !== null} loading={pending === "now"} onClick={() => void run("now", adminApi.backUp, "バックアップを始めました")}>今すぐバックアップ</Button>
        </div>
      </Stack>
    </Card>
  );
}
