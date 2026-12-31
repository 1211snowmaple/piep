import { Button } from "@mantine/core";
import { SettingRow } from "@/components/SettingRow";
import { Icons, IconSize } from "@/lib/icons";
import { formatBytes, formatNumber } from "@/lib/format";
import { openFilesystemPath } from "@/services/openerApi";
import { ShelfBackupCard, ShelfBackupHead } from "./ShelfBackupCard";
import { SettingsGroup } from "./SettingsParts";

export function LibrarySection({ stats, path, runtime, pending, busy, reimport }: {
  stats?: { totalWorks: number; totalAssets: number; totalSizeBytes: number };
  path?: string;
  runtime: boolean;
  pending: boolean;
  busy: boolean;
  reimport: () => void;
}) {
  return <>
    <ShelfBackupHead />
    <dl className="settings-totals">
      <div><dt>作品</dt><dd>{formatNumber(stats?.totalWorks)}作品</dd></div>
      <div><dt>画像・添付</dt><dd>{formatNumber(stats?.totalAssets)}件</dd></div>
      <div><dt>使用容量</dt><dd>{formatBytes(stats?.totalSizeBytes ?? 0)}</dd></div>
    </dl>
    <SettingsGroup title="保存先">
      <SettingRow
        label={<span className="settings-path">{path || "読み込み中…"}</span>}
        description="作品・画像・編集・読書位置"
        control={<Button variant="default" disabled={!runtime || !path} leftSection={<Icons.openFolder size={IconSize.menu} />} onClick={() => path && openFilesystemPath(path)}>フォルダーを開く</Button>}
      />
    </SettingsGroup>
    <ShelfBackupCard runtime={runtime} busy={busy}>
      <SettingRow
        label="保存フォルダーを読み込む"
        description="アプリのフォルダーの downloads に置いた作品のうち、ライブラリに無い物を版ごと追加します。ライブラリにある作品と、外した作品は変わりません"
        control={<Button variant="default" disabled={!runtime || busy} loading={pending} onClick={reimport}>フォルダーを読み込む</Button>}
      />
    </ShelfBackupCard>
  </>;
}
