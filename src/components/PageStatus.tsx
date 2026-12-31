import type { ReactNode } from "react";

/**
 * 画面全体の状態を、題の下の一行で言う。
 *
 * 文が変わっても下の中身が動かないよう、いつも一行ぶんの場所を取る。
 */
export function PageStatus({ tone, icon, title, sub, children, links }: {
  tone?: "ok" | "warn" | "bad";
  icon?: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  /** 文のすぐ後に置く物（進み具合の棒など）。 */
  children?: ReactNode;
  /** 右端に置く操作。 */
  links?: ReactNode;
}) {
  return (
    <div className="page-status" data-tone={tone}>
      {icon && <span className="page-status__icon">{icon}</span>}
      <div className="page-status__copy" role="status" aria-live="polite"><b>{title}</b>{sub && <span>{sub}</span>}</div>
      {children}
      {links && <div className="page-status__links">{links}</div>}
    </div>
  );
}
