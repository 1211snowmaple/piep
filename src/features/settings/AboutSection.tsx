import { Badge } from "@mantine/core";
import { SettingRow } from "@/components/SettingRow";
import { providers } from "@/lib/providers";
import { AppUpdateCard } from "./AppUpdateCard";
import { SettingsGroup } from "./SettingsParts";
import { ProviderGlyph } from "@shared/ui/ProviderMark";

export function AboutSection({ runtime }: { runtime: boolean }) {
  return <>
    <AppUpdateCard runtime={runtime} />
    <SettingsGroup title="対応している取得元">
      {Object.values(providers).map((provider) => <SettingRow
        key={provider.id}
        icon={<ProviderGlyph provider={provider.id} />}
        label={provider.label}
        description={provider.description}
        control={<Badge variant="light" color={provider.capability === "available" ? "green" : "gray"}>{provider.capability === "available" ? "対応" : "計画中"}</Badge>}
      />)}
    </SettingsGroup>
    <div className="settings-footnotes">
      <p className="message">piepは、保存した作品を自分の手元で読み続けるためのアプリです。検索・読書・編集・更新の確認・EPUBの書き出しを一つにまとめています。</p>
      <p>各サービスの公式アプリではありません。利用規約と作品の権利を守って使ってください。</p>
    </div>
  </>;
}
