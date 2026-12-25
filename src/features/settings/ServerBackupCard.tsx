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

function runningText({ after }: RemoteServerBackup): string {
  return after?.state === "pending" ? "バックアップ後のコマンドを動かしています" : "作っています";
}

/** バックアップ後のコマンドが失敗したときの案内。うまくいったか、動かしていなければ null。 */
function afterProblem({ after }: RemoteServerBackup): string | null {
  if (after?.state === "failed") return "バックアップ後のコマンドを終えられませんでした。サーバーの記録を確かめてください";
  if (after?.state === "exited" && after.code !== 0) return `バックアップ後のコマンドが失敗しました（終了コード ${after.code}）`;
  return null;
}

export function ServerBackupCard({ backup, disabled, active, perform }: Props) {
  const problem = afterProblem(backup);
  return (
    <section className="sv-card sv-bar" aria-label="サーバーのバックアップ">
      <div>
        <Text size="sm" fw={650}>サーバーのバックアップ</Text>
        <Text size="sm" c="dimmed">
          {backup.time
            ? `配信中のライブラリを毎日 ${backup.time} に写します`
            : "毎日は作らない設定です。押したときに、配信中のライブラリを写します"}
        </Text>
        <Text size="sm" mt={4} role="status">{backup.running ? runningText(backup) : resultText(backup)}</Text>
        {backup.failed && !backup.running && (
          <Text size="sm" mt={4} c="red">前回は作れませんでした。サーバーの空き容量と記録を確かめてください</Text>
        )}
        {problem && !backup.running && (
          <Text size="sm" mt={4} c="red">{problem}</Text>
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
