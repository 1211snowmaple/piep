import type { ReactNode } from "react";
import { ActionIcon, Button, Group, Tooltip } from "@mantine/core";
import { IconSize, type LucideIcon } from "@/lib/icons";

interface ActionBarItem {
  key: string;
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  /** 主操作はひとつだけ。既定は枠線だけの補助操作。 */
  primary?: boolean;
  /** 補助のまま文字も添える。絵だけでは通じない操作に使う。 */
  text?: boolean;
  loading?: boolean;
  disabled?: boolean;
  /** ツールチップと読み上げの文言。押せない理由を足すときに使い、ボタンの文字（幅）は変えない。 */
  hint?: string;
}

/**
 * 詳細見出しに付随する操作の列。
 *
 * 文字を書くのは主操作と、絵だけでは通じない操作だけで、補助操作は枠の付いたアイコンにする。全部に文字を
 * 書くと、どれも同じ重さの札が並び、主操作が埋もれる。名前はツールチップと
 * 読み上げ（aria-label）に残る。
 *
 * 折り返さない。同じ性格の操作が2行に割れると、1つだけ取り残されたものが
 * 別の何かに見える。幅が足りないときは主操作の文字も畳み、押せる場所は減らさない。
 * 畳む境目は画面幅ではなく、この列が実際に置かれている場所の幅で決める。
 * サイドバーが開いているかどうかで、同じ画面幅でも余りが 130px 変わるため。
 */
export function ActionBar({ items, label, leading }: { items: ActionBarItem[]; label: string; /** 先頭に置く、状態を持つ操作。 */ leading?: ReactNode }) {
  return (
    <Group gap={6} wrap="nowrap" className="action-bar" role="group" aria-label={label}>
      {leading}
      {items.map((item) => (
        <Tooltip key={item.key} label={item.hint ?? item.label}>
          {item.primary || item.text ? (
            <Button
              variant={item.primary ? undefined : "default"}
              className="action-bar__item"
              loading={item.loading}
              disabled={item.disabled}
              aria-label={item.hint ?? item.label}
              leftSection={<item.icon size={IconSize.menu} />}
              onClick={item.onClick}
            >
              <span className="action-bar__label">{item.label}</span>
            </Button>
          ) : (
            <ActionIcon
              className="action-bar__item"
              variant="default"
              size={38}
              loading={item.loading}
              disabled={item.disabled}
              aria-label={item.hint ?? item.label}
              onClick={item.onClick}
            >
              <item.icon size={IconSize.action} />
            </ActionIcon>
          )}
        </Tooltip>
      ))}
    </Group>
  );
}
