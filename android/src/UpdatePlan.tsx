import { formatNumber } from "@shared/format";
import { useId, type ReactNode } from "react";
import { providerLabel } from "@shared/brand/providers";
import type { MobileUpdateCheck, MobileUpdatePlan, MobileUpdateSchedule, MobileUpdateSettings } from "@shared/mobileApi";
import { choices, daysLabel, HOURS, hoursLabel, nextLabel, REVISION_DAYS } from "@shared/updatePlan";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { Toggle } from "./ReaderSettings";

const LIMITS = [50, 100, 200, 300, 500, 1000];
const works = (value: number) => `${formatNumber(value)}作品`;

/** サーバーの自動保存の入切と、取得元ごとの間隔・上限。変えるとすぐサーバーに反映する。 */
export function UpdatePlan({ data, disabled, onChange }: { data: MobileUpdateCheck; disabled: boolean; onChange: (settings: MobileUpdateSettings) => void }) {
  return <section className="settings-card update-plan" aria-label="自動保存の設定">
    <Toggle label="決めた間隔で確認する" help={data.enabled ? nextLabel(data.next) ?? "確認する間隔を選んでください" : "オフにしても、間隔は残ります"} checked={data.enabled} disabled={disabled} onChange={(enabled) => onChange({ enabled, plans: [] })} />
    {data.schedules.map((item) => <SourcePlan key={item.plan.source} item={item} disabled={disabled} onChange={(plan) => onChange({ enabled: data.enabled, plans: [plan] })} />)}
    <p className="save-note">取得元の負担を減らすため、開始が最大30分遅れることがあります。改稿は、更新監視中の作品を決めた日数で一周するよう、毎日少しずつ確認します。</p>
  </section>;
}

function SourcePlan({ item, disabled, onChange }: { item: MobileUpdateSchedule; disabled: boolean; onChange: (plan: MobileUpdatePlan) => void }) {
  const { plan } = item;
  const name = providerLabel(plan.source);
  const full = item.savedToday >= plan.dailySaves;
  return <section className="update-plan-source" aria-label={name}>
    <h3><ProviderMark provider={plan.source} compact />{name}</h3>
    <Row label="新作の確認" note={nextLabel(item.nextNewWorks)} source={name} disabled={disabled} value={plan.newWorksHours} options={choices(HOURS, plan.newWorksHours, hoursLabel)} onChange={(newWorksHours) => onChange({ ...plan, newWorksHours })} />
    <Row label="改稿の確認" note={nextLabel(item.nextRevisions)} source={name} disabled={disabled} value={plan.revisionDays} options={choices(REVISION_DAYS, plan.revisionDays, daysLabel)} onChange={(revisionDays) => onChange({ ...plan, revisionDays })} />
    <Row label="1日の保存上限" note={`今日 ${works(item.savedToday)}${full ? "・上限に達しました" : ""}`} source={name} disabled={disabled} value={plan.dailySaves} options={choices(LIMITS, plan.dailySaves, works)} onChange={(dailySaves) => onChange({ ...plan, dailySaves })} />
  </section>;
}

function Row({ label, note, source, value, options, disabled, onChange }: { label: string; note: ReactNode; source: string; value: number; options: { value: string; label: string }[]; disabled: boolean; onChange: (value: number) => void }) {
  const id = useId();
  return <div className="update-plan-row">
    <span><label htmlFor={id}>{label}</label>{note && <small>{note}</small>}</span>
    <select id={id} className="filter-select" aria-label={`${source}の${label}`} disabled={disabled} value={value} onChange={(event) => onChange(Number(event.target.value))}>{options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
  </div>;
}
