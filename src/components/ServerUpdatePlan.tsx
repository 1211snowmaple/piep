import { useEffect, useState, type ReactNode } from "react";
import { NumberInput, Select, Text, TextInput } from "@mantine/core";
import { formatNumber } from "@/lib/format";
import { getProvider } from "@/lib/providers";
import { daysLabel, hoursLabel, nextLabel, planOf, SERVER_UPDATE_SOURCES, type ServerSourcePlan, type ServerUpdates, type ServerUpdateSettings } from "@/lib/serverUpdates";

const HOURS = [1, 2, 3, 4, 6, 8, 12, 24, 48, 72, 168, 0];
const DAYS = [1, 3, 7, 14, 30, 0];

/** 選べる値。設定ファイルで決めた値も、選び直すまで失わない。 */
function choices(values: number[], current: number, label: (value: number) => string) {
  const all = values.includes(current) ? values : [...values, current].sort((a, b) => (a || Infinity) - (b || Infinity));
  return all.map((value) => ({ value: String(value), label: label(value) }));
}

/** 取得元ごとの間隔と上限。デスクトップ版の設定と管理画面で同じ物を使う。 */
export function ServerUpdatePlan({ updates, disabled, onChange }: {
  updates: ServerUpdates;
  disabled: boolean;
  onChange: (settings: ServerUpdateSettings) => void;
}) {
  const settings = planOf(updates);
  const [time, setTime] = useState(updates.time);
  useEffect(() => setTime(updates.time), [updates.time]);
  const row = (label: string, cell: (key: "pixiv" | "fanbox", name: string) => ReactNode) => (
    <div className="server-plan__row" role="row">
      <span className="server-plan__label" role="rowheader">{label}</span>
      {SERVER_UPDATE_SOURCES.map(({ key, label: name }) => <div key={key} className="server-plan__cell" role="cell" data-source={name}>{cell(key, name)}</div>)}
    </div>
  );
  const change = (key: "pixiv" | "fanbox", patch: Partial<ServerSourcePlan>) => onChange({ ...settings, [key]: { ...settings[key], ...patch } });
  const source = (key: string) => updates.sources.find((item) => item.source === key);
  const note = (text: string | null) => text && <Text size="xs" c="dimmed" className="server-plan__note">{text}</Text>;
  return (
    <div className="server-plan">
      <div className="server-plan__table" role="table" aria-label="間隔と上限">
        <div className="server-plan__row server-plan__head" role="row">
          <span role="columnheader" className="server-plan__label" aria-label="項目" />
          {SERVER_UPDATE_SOURCES.map(({ key, label }) => {
            const provider = getProvider(key);
            return <div key={key} className="server-plan__cell" role="columnheader"><span aria-hidden style={{ color: provider.color, display: "flex" }}>{provider.icon}</span><b>{label}</b>{!source(key)?.connected && note("接続なし")}</div>;
          })}
        </div>
        {row("新作の確認", (key, name) => <>
          <Select aria-label={`${name}の新作の確認`} w={150} disabled={disabled} allowDeselect={false} data={choices(HOURS, settings[key].newWorksHours, hoursLabel)} value={String(settings[key].newWorksHours)} onChange={(value) => value !== null && change(key, { newWorksHours: Number(value) })} />
          {note(nextLabel(source(key)?.nextNewWorks ?? null))}
        </>)}
        {row("改稿の確認", (key, name) => <>
          <Select aria-label={`${name}の改稿の確認`} w={150} disabled={disabled} allowDeselect={false} data={choices(DAYS, settings[key].revisionDays, daysLabel)} value={String(settings[key].revisionDays)} onChange={(value) => value !== null && change(key, { revisionDays: Number(value) })} />
          {note(nextLabel(source(key)?.nextRevisions ?? null))}
        </>)}
        {row("1日の保存上限", (key, name) => <>
          <SaveLimit label={`${name}の1日の保存上限`} value={settings[key].dailySaves} disabled={disabled} onCommit={(dailySaves) => change(key, { dailySaves })} />
          {note(source(key)?.connected ? `今日 ${formatNumber(source(key)?.savedToday)}作品${(source(key)?.savedToday ?? 0) >= settings[key].dailySaves ? "・上限に達しました" : ""}` : null)}
        </>)}
      </div>
      <div className="server-plan__start">
        <span className="server-plan__label" aria-hidden>開始時刻</span>
        <TextInput
          type="time"
          aria-label="開始時刻"
          aria-describedby="server-plan-time"
          w={120}
          disabled={disabled}
          value={time}
          onChange={(event) => setTime(event.currentTarget.value)}
          onBlur={() => { if (!time) setTime(updates.time); else if (time !== updates.time) onChange({ ...settings, time }); }}
        />
        <Text id="server-plan-time" size="sm" c="dimmed">この時刻から数えて確認します。取得元の負担を減らすため、最大30分遅れて始めます。改稿は、監視対象の全体を決めた日数で一周するよう、毎日少しずつ確認します。</Text>
      </div>
    </div>
  );
}

function SaveLimit({ label, value, disabled, onCommit }: { label: string; value: number; disabled: boolean; onCommit: (value: number) => void }) {
  const [draft, setDraft] = useState<number | string>(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (typeof draft !== "number" || draft < 1) setDraft(value);
    else if (draft !== value) onCommit(draft);
  };
  return <NumberInput aria-label={label} w={150} suffix="作品" min={1} max={10_000} hideControls allowDecimal={false} allowNegative={false} clampBehavior="strict" thousandSeparator="," disabled={disabled} value={draft} onChange={setDraft} onBlur={commit} onKeyDown={(event) => { if (event.key === "Enter") commit(); }} />;
}
