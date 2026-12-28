import { Button, Text } from "@mantine/core";
import { backupProblems, backupState, type ServerBackup } from "@/lib/serverBackup";
import { serverBackUpRemote } from "@/services/serverApi";

interface Props {
  backup: ServerBackup;
  disabled: boolean;
  active: string | null;
  perform: (action: () => Promise<void>, name?: string) => Promise<void>;
}

export function ServerBackupCard({ backup, disabled, active, perform }: Props) {
  return (
    <section className="sv-card sv-bar" aria-label="サーバーのバックアップ">
      <div>
        <Text size="sm" fw={650}>サーバーのバックアップ</Text>
        <Text size="sm" c="dimmed">
          {backup.enabled
            ? `配信中のライブラリを毎日 ${backup.time} に写します`
            : "毎日は作らない設定です。押したときに、配信中のライブラリを写します"}
        </Text>
        <Text size="sm" mt={4} role="status">{backupState(backup)}</Text>
        {backupProblems(backup).map((problem) => <Text key={problem} size="sm" mt={4} c="red">{problem}</Text>)}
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
