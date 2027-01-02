import { useEffect, useRef, useState, type ReactNode } from "react";
import { Select, Text } from "@mantine/core";
import { CommitNumber } from "@/components/CommitNumber";
import { TimeField } from "@/components/TimeField";
import { formatNumber } from "@/lib/format";
import { getProvider } from "@/lib/providers";
import { planOf, SERVER_UPDATE_SOURCES, type ServerSourcePlan, type ServerUpdates, type ServerUpdateSettings } from "@/lib/serverUpdates";
import { choices, daysLabel, HOURS, hoursLabel, nextLabel, REVISION_DAYS } from "@shared/updatePlan";
import { ProviderGlyph } from "@shared/ui/ProviderMark";

/**
 * 取得元ごとの間隔と上限。デスクトップ版の設定と管理画面で同じ物を使う。
 *
 * 保存している間も欄を止めない。止めると、次の欄へ移ろうとしたキーボードの位置が失われる。
 * 続けて変えた分は、前の保存が終わってから順に送る。
 */
export function ServerUpdatePlan({ updates, disabled: blocked, onChange }: {
  updates: ServerUpdates;
  disabled: boolean;
  onChange: (settings: ServerUpdateSettings) => Promise<void>;
}) {
  /** 送っている途中の設定。終わったら、サーバーの答えた値に戻す。 */
  const [draft, setDraft] = useState<ServerUpdateSettings | null>(null);
  const latest = useRef<ServerUpdateSettings | null>(null);
  const queue = useRef(Promise.resolve());
  const settings = draft ?? planOf(updates);
  const disabled = blocked && !draft;
  const send = (patch: (current: ServerUpdateSettings) => ServerUpdateSettings) => {
    const next = patch(latest.current ?? planOf(updates));
    latest.current = next;
    setDraft(next);
    queue.current = queue.current.then(() => onChange(next)).catch(() => undefined).then(() => {
      if (latest.current !== next) return;
      latest.current = null;
      setDraft(null);
    });
  };
  const [time, setTime] = useState(updates.time);
  useEffect(() => setTime(updates.time), [updates.time]);
  const row = (label: string, cell: (key: "pixiv" | "fanbox", name: string) => ReactNode) => (
    <div className="server-plan__row" role="row">
      <span className="server-plan__label" role="rowheader">{label}</span>
      {SERVER_UPDATE_SOURCES.map(({ key, label: name }) => <div key={key} className="server-plan__cell" role="cell" data-source={name}>{cell(key, name)}</div>)}
    </div>
  );
  const change = (key: "pixiv" | "fanbox", patch: Partial<ServerSourcePlan>) => send((current) => ({ ...current, [key]: { ...current[key], ...patch } }));
  const source = (key: string) => updates.sources.find((item) => item.source === key);
  // 期限が切れている間は、時刻が来ても確かめられない。
  const nextAt = (key: string, kind: "nextNewWorks" | "nextRevisions") => { const item = source(key); return nextLabel(item && !item.expired ? item[kind] : null); };
  const note = (text: string | null) => text && <Text size="xs" c="dimmed" className="server-plan__note">{text}</Text>;
  return (
    <div className="server-plan">
      <div className="server-plan__table" role="table" aria-label="間隔と上限">
        <div className="server-plan__row server-plan__head" role="row">
          <span role="columnheader" className="server-plan__label" aria-label="項目" />
          {SERVER_UPDATE_SOURCES.map(({ key, label }) => {
            const provider = getProvider(key);
            return <div key={key} className="server-plan__cell" role="columnheader"><ProviderGlyph provider={provider.id} /><b>{label}</b>{!source(key)?.connected && note("接続なし")}</div>;
          })}
        </div>
        {row("新作の確認", (key, name) => <>
          <Select aria-label={`${name}の新作の確認`} w={150} disabled={disabled} allowDeselect={false} data={choices(HOURS, settings[key].newWorksHours, hoursLabel)} value={String(settings[key].newWorksHours)} onChange={(value) => value !== null && change(key, { newWorksHours: Number(value) })} />
          {note(nextAt(key, "nextNewWorks"))}
          {/* 狭い幅では取得元の見出しを出さないので、ここで知らせる。 */}
          {!source(key)?.connected && <Text size="xs" c="dimmed" className="server-plan__note server-plan__note--narrow">接続なし</Text>}
        </>)}
        {row("改稿の確認", (key, name) => <>
          <Select aria-label={`${name}の改稿の確認`} w={150} disabled={disabled} allowDeselect={false} data={choices(REVISION_DAYS, settings[key].revisionDays, daysLabel)} value={String(settings[key].revisionDays)} onChange={(value) => value !== null && change(key, { revisionDays: Number(value) })} />
          {note(nextAt(key, "nextRevisions"))}
        </>)}
        {row("1日の保存上限", (key, name) => <>
          <CommitNumber label={`${name}の1日の保存上限`} w={150} suffix="作品" min={1} max={10_000} value={settings[key].dailySaves} disabled={disabled} onCommit={(dailySaves) => change(key, { dailySaves })} />
          {note(source(key)?.connected ? `今日 ${formatNumber(source(key)?.savedToday)}作品${(source(key)?.savedToday ?? 0) >= settings[key].dailySaves ? "・上限に達しました" : ""}` : null)}
        </>)}
      </div>
      <div className="server-plan__start">
        <span className="server-plan__label" aria-hidden>開始時刻</span>
        <TimeField
          hideLabel
          label="開始時刻"
          describedBy="server-plan-time"
          disabled={disabled}
          value={time}
          onChange={setTime}
          onCommit={() => { if (!time) setTime(updates.time); else if (time !== settings.time) send((current) => ({ ...current, time })); }}
        />
        <Text id="server-plan-time" size="sm" c="dimmed">この時刻から数えて確認します。取得元の負担を減らすため、最大30分遅れて始めます。改稿は、監視対象の全体を決めた日数で一周するよう、毎日少しずつ確認します。</Text>
      </div>
    </div>
  );
}
