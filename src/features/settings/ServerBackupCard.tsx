import { Button, Text } from "@mantine/core";
import { formatNumber } from "@/lib/format";
import { relativeTime } from "@/lib/serverFormat";
import { serverBackUpRemote, type RemoteServerBackup } from "@/services/serverApi";

interface Props {
  backup: RemoteServerBackup;
  disabled: boolean;
  active: string | null;
  perform: (action: () => Promise<void>, name?: string) => Promise<void>;
}

function resultText({ lastAt, copies }: RemoteServerBackup): string {
  if (!lastAt) return "まだ作っていません";
  return `前回 ${relativeTime(lastAt)}・${formatNumber(copies)} 個を保管`;
}

export function ServerBackupCard({ backup, disabled, active, perform }: Props) {
  return (
    <section className="sv-card sv-bar" aria-label="サーバーのバックアップ">
      <div>
        <Text size="sm" fw={650}>サーバーのバックアップ</Text>
        <Text size="sm" c="dimmed">
          {backup.time
            ? `配信中のライブラリを毎日 ${backup.time} に写します`
            : "毎日は作らない設定です。押したときに、配信中のライブラリを写します"}
        </Text>
        <Text size="sm" mt={4} role="status">{backup.running ? "作っています" : resultText(backup)}</Text>
        {backup.failed && !backup.running && (
          <Text size="sm" mt={4} c="red">前回は作れませんでした。サーバーの空き容量と記録を確かめてください</Text>
        )}
      </div>
      <Button
        size="xs"
        variant="default"
        style={{ flex: "none" }}
        disabled={disabled || backup.running}
        loading={active === "backup"}
        onClick={() => void perform(serverBackUpRemote, "backup")}
      >
        今すぐバックアップ
      </Button>
    </section>
  );
}
