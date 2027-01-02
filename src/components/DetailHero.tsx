import type { ReactNode } from "react";
import { ActionIcon, Card, Title, Tooltip } from "@mantine/core";
import { Icons, IconSize } from "@/lib/icons";

/**
 * 作者・シリーズ・コレクションの画面の頭。作品の画面（`WorkHero`）と同じ並びにする。
 *
 * 右上は取得元への操作、右下は自分の操作。右下は「読む → 更新監視 → その画面だけの操作 → …」の順で、
 * どの画面でも同じ操作が同じ所にある。
 */
export function DetailHero({ cover, banner, title, marks, utility, children, facts, actions }: {
  cover: ReactNode;
  /** 作者の画面の背景画像。 */
  banner?: ReactNode;
  title: string;
  marks: ReactNode;
  utility?: ReactNode;
  /** 紹介文とリンク。 */
  children?: ReactNode;
  facts: ReactNode;
  actions: ReactNode;
}) {
  return (
    <Card className="detail-hero" padding={0}>
      {banner}
      <div className="work-hero work-hero--group">
        <div className="detail-hero__cover">{cover}</div>
        <div className="work-hero__copy">
          <div className="work-hero__toprow">
            <div className="work-hero__lead">
              <Title order={1} className="work-hero__title detail-hero__title">{title}</Title>
              <div className="work-hero__marks">{marks}</div>
            </div>
            {utility && <div className="work-hero__utility">{utility}</div>}
          </div>
          {children && <div className="detail-hero__about">{children}</div>}
          <div className="work-hero__actionbar">
            <div className="work-hero__facts">{facts}</div>
            <div className="work-hero__actions">{actions}</div>
          </div>
        </div>
      </div>
    </Card>
  );
}

export function HeroFact({ children }: { children: ReactNode }) {
  return <span className="work-hero__fact">{children}</span>;
}

/** 更新監視の切り替え。作品・作者・シリーズのどの画面でも、お気に入りと並ぶ印だけの形で、入れると色が付く。 */
export function WatchToggle({ hint, label, watching, disabled, onChange }: { hint: string; label: string; watching: boolean; disabled: boolean; onChange: (next: boolean) => void }) {
  return (
    <Tooltip label={watching ? `監視中：${hint}` : hint}>
      <ActionIcon
        className="work-hero__action"
        size={38}
        variant="default"
        role="switch"
        aria-checked={watching}
        aria-label={label}
        style={watching ? { "--ai-color": "var(--flag-watch)", "--ai-bg": "var(--flag-watch-bg)" } : undefined}
        disabled={disabled}
        onClick={() => onChange(!watching)}
      >
        <Icons.watch size={IconSize.action} />
      </ActionIcon>
    </Tooltip>
  );
}
