import { Button } from "@mantine/core";
import { SettingRow } from "@/components/SettingRow";
import { Icons, IconSize } from "@/lib/icons";
import { backupProblems, backupState, type ServerBackup } from "@/lib/serverBackup";
import { serverBackUpRemote } from "@/services/serverApi";

interface Props {
  backup: ServerBackup;
  disabled: boolean;
  active: string | null;
  perform: (action: () => Promise<void>, name?: string) => Promise<void>;
}

export function ServerBackupRow({ backup, disabled, active, perform }: Props) {
  return <SettingRow
    icon={<Icons.database size={IconSize.menu} />}
    label="サーバーのバックアップ"
    description={<>
      <span role="status">{backupState(backup)}</span>
      {backupProblems(backup).map((problem) => <span key={problem} className="settings-range settings-error">{problem}</span>)}
    </>}
    aside={backup.enabled ? `毎日 ${backup.time}` : "自動のバックアップはオフ"}
    control={<Button variant="default" aria-label="今すぐバックアップ" disabled={disabled || backup.running} loading={active === "backup"} onClick={() => void perform(serverBackUpRemote, "backup")}>今すぐ作成</Button>}
  />;
}
