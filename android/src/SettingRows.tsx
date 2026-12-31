import type { ReactNode } from "react";
import { Icons } from "./icons";

/** 設定の一まとまり。見出しの下に、行を一枚の面で並べる。 */
export function SettingGroup({ title, note, children }: { title: string; /** 見出しの下の一言。 */ note?: string; children: ReactNode }) {
  return <section className="setting-section" aria-label={title}>
    <h2 className="settings-group">{title}</h2>
    {note && <p className="settings-note">{note}</p>}
    <div className="settings-card setting-list">{children}</div>
  </section>;
}

/** 押すと別の画面へ進む一行。今の値は右に添える。 */
export function SettingLink({ icon, title, detail, tone, value, onClick }: { icon?: ReactNode; title: string; detail?: string | null; tone?: "ok" | "warn"; value?: string; onClick: () => void }) {
  return <button type="button" className="setting-link" onClick={onClick}>
    {icon}
    <span className="setting-text"><span>{title}</span>{detail && <small data-tone={tone}>{detail}</small>}</span>
    {value && <span className="setting-value">{value}</span>}
    <Icons.next aria-hidden="true" />
  </button>;
}

/** その場で選ぶ一行。 */
export function SettingChoice<T extends string>({ label, name = label, value, options, onChange }: { label: string; /** 読み上げる名前。 */ name?: string; value: T; options: [T, string][]; onChange: (value: T) => void }) {
  return <div className="setting-choice"><span>{label}</span><div role="group" aria-label={name}>
    {options.map(([id, text]) => <button key={id} type="button" className={value === id ? "selected" : ""} aria-pressed={value === id} onClick={() => onChange(id)}>{text}</button>)}
  </div></div>;
}
