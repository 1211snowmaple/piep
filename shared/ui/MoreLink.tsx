import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Icons } from "../icons";
import "../design/more-link.css";

/**
 * 行き先を示す字。「すべて表示 ›」のように、押すと別の画面へ移るだけの物に使う。
 *
 * 枠も地も付けない。見出しの横で札の形をしていると、移るだけの物が操作に見えて、
 * 本当の操作より目立つ。何かを変える物は、白地の札（`variant="default"`）にする。
 */
export function MoreLink({ children, lead, className, ...rest }: { children: ReactNode; /** 先頭へ戻るなど、右へ進まない行き先の印。付けたときは「›」を出さない。 */ lead?: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" {...rest} className={className ? `more-link ${className}` : "more-link"}>
      {lead}
      <span>{children}</span>
      {!lead && <Icons.next size={16} aria-hidden="true" />}
    </button>
  );
}
