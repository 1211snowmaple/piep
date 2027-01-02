import { foldText } from "@shared/searchText";
import { useState } from "react";
import { Group, NavLink, Text, TextInput } from "@mantine/core";
import { BetaBadge } from "@/components/BetaBadge";
import { Icons, IconSize, type LucideIcon } from "@/lib/icons";

interface SettingsItem { id: string; label: string; description: string; icon: LucideIcon; group: string; keywords?: string; beta?: boolean;
  /** 直す必要があるとき、その理由。項目に赤い点を付ける。 */
  problem?: string }

export function SettingsNavigation({ items, active, onSelect }: { items: SettingsItem[]; active: string; onSelect: (id: string) => void }) {
  const [query, setQuery] = useState("");
  const visible = items.filter((item) => foldText(`${item.label} ${item.description} ${item.keywords ?? ""} ${item.beta ? "β ベータ" : ""}`).includes(foldText(query)));
  return <nav className="settings-nav" aria-label="設定の項目">
    <TextInput className="settings-nav__search" size="sm" aria-label="設定項目を検索" placeholder="設定項目を検索" value={query} onChange={(event) => setQuery(event.currentTarget.value)} leftSection={<Icons.search size={IconSize.menu} />} />
    <div className="settings-nav__groups">
      {[...new Set(visible.map((item) => item.group))].map((group) => <div key={group} className="settings-nav__group">
        <Text className="settings-nav__title">{group}</Text>
        {visible.filter((item) => item.group === group).map((item) => { const Icon = item.icon; return <NavLink component="button" type="button" key={item.id} active={active === item.id} aria-current={active === item.id ? "page" : undefined} label={<Group gap={6} wrap="nowrap" component="span">{item.label}{item.beta && <BetaBadge />}{item.problem && <span className="settings-nav__problem" role="img" aria-label={item.problem} title={item.problem} />}</Group>} description={item.description} leftSection={<Icon size={18} />} onClick={() => { onSelect(item.id); setQuery(""); }} />; })}
      </div>)}
    </div>
    {!visible.length && <div className="settings-nav__empty">
      <Text size="sm" c="dimmed">該当する設定はありません。</Text>
      <Text size="sm" c="dimmed" mt={6}>文字の大きさと縦書きは読む画面、自動確認は「新作・改稿」、本の体裁は「書き出し」で変えられます。</Text>
    </div>}
  </nav>;
}
