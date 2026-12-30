import { useEffect, useState } from "react";
import { Button, NumberInput, Switch } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ErrorState, LoadingState } from "@/components/AsyncState";
import { SettingRow } from "@/components/SettingRow";
import { errorMessage, formatNumber } from "@/lib/format";
import { applyAdvancedSettings } from "@/lib/advancedSettings";
import {
  defaultAdvancedValues,
  getAdvancedSettings,
  saveAdvancedSettings,
  type AdvancedSettingGroup,
  type AdvancedSettingSpec,
  type AdvancedSettingUnit,
} from "@/services/advancedSettingsApi";
import { SettingsGroup, SettingsHead, SettingsSaveBar, useUnsavedSettings } from "./SettingsParts";

const QUERY_KEY = ["advanced-settings"];

const GROUPS: { id: AdvancedSettingGroup; title: string; note?: string }[] = [
  {
    id: "source",
    title: "取得元との通信",
    note: "待ち時間は初期設定の半分までしか短くできません。短くすると取得制限を受けやすくなり、続けるとアカウントが停止されることがあります。",
  },
  { id: "history", title: "履歴" },
  { id: "server", title: "サーバーへの自動送信" },
  { id: "assist", title: "AI" },
  { id: "reading", title: "読む" },
];

/** 項目ごとの説明。名前と範囲は Rust から来る。ここには「変えると何が起きるか」だけ書く。 */
export const ADVANCED_DESCRIPTIONS: Record<string, string> = {
  requestGapMs: "保存・更新の確認・一覧の取得のすべてで、続けて問い合わせるときにあける時間です。",
  updateCheckDelayMs: "長くすると確認に時間がかかるぶん、取得元に断られにくくなります。",
  newWorksDelayMs: "新作だけを見る軽い確認で使います。",
  rateLimitRetries: "取得制限に当たった作品を、待ってから試し直す回数です。0 にすると、すぐ失敗として扱います。",
  consecutiveErrorLimit: "取得制限以外の失敗がこの回数続いたら、確認を一時停止します。",
  skipUnconfirmedWatchItems: "一覧を完全に確認できない対象や、再試行しても通信できない対象を、その回だけ飛ばします。認証の更新、取得制限、連続したエラーでは停止します。",
  deepCheckIntervalDays: "一覧の情報が同じでも、この日数が過ぎた作品は本文まで確かめます。短くすると文字数の変わらない直しに早く気づきますが、取得が増えます。",
  sourceTimeoutSecs: "応答が無いまま、この時間が過ぎたら諦めます。回線が遅いときは長くしてください。",
  assetDownloadConcurrency: "1 にすると、画像の多い作品の保存が遅くなるかわりに、配信元への負担が減ります。",
  repairAttempts: "挿絵や添付が取れなかった作品、作品情報が伏せられていた作品を、同じ状態のまま何回まで取りに行くかです。最初の保存も 1 回に数えます。1 にすると取り直しません。",
  keepUpdateJobs: "終わった確認を、新しい方からこの件数だけ残します。",
  keepUpdateJobDays: "これより古い確認は、次に起動したときに消します。",
  operationJobsKept: "保存や書き出しなどの記録を、新しい方からこの件数だけ残します。",
  autoSendQuietMinutes: "保存の途中で何度も送らないよう、ライブラリの変更が止んでからこれだけ待って送ります。",
  autoSendRetryMinutes: "送れなかったときは、これだけ待ってから試し直します。",
  assistTimeoutSecs: "手元で動かしている遅いモデルでは、長くすると最後まで答えを待てます。全文を送る問い合わせは、短くしても 300 秒は待ちます。",
  readingCharsPerMinute: "読み終わるまでの目安の時間を、この速さで計算します。",
};

/** 保存の単位と、見せる単位の違い。ミリ秒は秒で見せる。 */
function toDisplay(unit: AdvancedSettingUnit, value: number): number {
  return unit === "milliseconds" ? value / 1000 : value;
}

function fromDisplay(unit: AdvancedSettingUnit, value: number): number {
  return unit === "milliseconds" ? Math.round(value * 1000) : Math.round(value);
}

/** 単位の言葉。数えるものは名前の終わりで「件」「本」「回」を分ける。 */
function unitLabel(spec: AdvancedSettingSpec): string {
  switch (spec.unit) {
    case "milliseconds":
    case "seconds":
      return "秒";
    case "minutes":
      return "分";
    case "days":
      return "日";
    case "charsPerMinute":
      return "字/分";
    case "toggle":
      return "";
    case "count":
      return spec.label.endsWith("回数") ? "回" : spec.label.endsWith("件数") ? "件" : "本";
  }
}

function describeValue(spec: AdvancedSettingSpec, value: number): string {
  return `${formatNumber(toDisplay(spec.unit, value))}${unitLabel(spec)}`;
}

function inRange(spec: AdvancedSettingSpec, value: number | undefined): boolean {
  return value !== undefined && Number.isFinite(value) && value >= spec.min && value <= spec.max;
}

export function AdvancedSection() {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: QUERY_KEY, queryFn: getAdvancedSettings });
  const [draft, setDraft] = useState<Record<string, number | undefined>>({});
  useEffect(() => {
    if (settings.data) setDraft(settings.data.values);
  }, [settings.data]);

  const save = useMutation({
    mutationFn: (values: Record<string, number>) => saveAdvancedSettings(values),
    onSuccess: (saved) => {
      applyAdvancedSettings(saved);
      queryClient.setQueryData(QUERY_KEY, saved);
      notifications.show({ color: "green", message: "詳細設定を保存しました" });
    },
    onError: (error) => notifications.show({ color: "red", title: "保存できませんでした", message: errorMessage(error) }),
  });

  const specs = settings.data?.specs ?? [];
  const dirty = Boolean(settings.data) && specs.some((spec) => draft[spec.key] !== settings.data?.values[spec.key]);
  const atDefaults = specs.every((spec) => draft[spec.key] === spec.default);

  const problems = specs.filter((spec) => !inRange(spec, draft[spec.key])).length;
  useUnsavedSettings(dirty);

  if (settings.isLoading) return <LoadingState label="詳細設定を読み込んでいます" />;
  if (settings.error) return <ErrorState error={settings.error} retry={() => settings.refetch()} />;

  return <>
    <SettingsHead
      title="詳細設定"
      {...(problems
        ? { tone: "bad" as const, status: `${problems}項目が範囲の外です`, sub: "直すと保存できます" }
        : { status: "ふだんは初期設定のままで使えます" })}
    />
    {GROUPS.map((group) => {
      const items = specs.filter((spec) => spec.group === group.id);
      if (!items.length) return null;
      return <SettingsGroup key={group.id} title={group.title} description={group.note}>
        {items.map((spec) => <AdvancedField
          key={spec.key}
          spec={spec}
          value={draft[spec.key]}
          onChange={(value) => setDraft((current) => ({ ...current, [spec.key]: value }))}
        />)}
      </SettingsGroup>;
    })}
    <SettingsSaveBar
      dirty={dirty}
      problem={problems ? `${problems}項目が範囲の外です` : null}
      saving={save.isPending}
      onDiscard={() => settings.data && setDraft(settings.data.values)}
      onSave={() => save.mutate(Object.fromEntries(specs.map((spec) => [spec.key, draft[spec.key] as number])))}
    >
      <Button variant="default" disabled={atDefaults || save.isPending} onClick={() => setDraft(defaultAdvancedValues(specs))}>初期設定に戻す</Button>
    </SettingsSaveBar>
  </>;
}

function AdvancedField({ spec, value, onChange }: { spec: AdvancedSettingSpec; value: number | undefined; onChange: (value: number | undefined) => void }) {
  const descriptionId = `advanced-${spec.key}`;
  const description = ADVANCED_DESCRIPTIONS[spec.key];
  if (spec.unit === "toggle") return <SettingRow
    label={spec.label}
    descriptionId={descriptionId}
    description={description}
    control={<Switch aria-label={spec.label} aria-describedby={descriptionId} checked={value === 1} onChange={(event) => onChange(event.currentTarget.checked ? 1 : 0)} />}
  />;
  const millis = spec.unit === "milliseconds";
  const invalid = value === undefined || !inRange(spec, value);
  const range = `${formatNumber(toDisplay(spec.unit, spec.min))}〜${formatNumber(toDisplay(spec.unit, spec.max))}${unitLabel(spec)}`;
  return <SettingRow
    label={spec.label}
    descriptionId={descriptionId}
    // 範囲の外でも行の高さは変えない。文を足さず、同じ所の範囲を赤くする。
    description={<>{description}<span className="settings-range" data-invalid={invalid || undefined}>{invalid ? `${range}で入力してください` : `初期設定 ${describeValue(spec, spec.default)}（${range}）`}</span></>}
    control={<NumberInput
      w={120}
      hideControls
      aria-label={spec.label}
      aria-describedby={descriptionId}
      value={value === undefined ? "" : toDisplay(spec.unit, value)}
      min={toDisplay(spec.unit, spec.min)}
      max={toDisplay(spec.unit, spec.max)}
      step={millis ? 0.1 : 1}
      decimalScale={millis ? 2 : 0}
      allowNegative={false}
      clampBehavior="none"
      suffix={` ${unitLabel(spec)}`}
      error={invalid}
      onChange={(next) => onChange(typeof next === "number" ? fromDisplay(spec.unit, next) : undefined)}
    />}
  />;
}
