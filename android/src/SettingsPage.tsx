import { THEME_CHOICES } from "@shared/themeChoices";
import { formatNumber } from "@shared/format";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { providerLabel } from "@shared/brand/providers";
import { READER_FONTS } from "@shared/readerType";
import { hoursLabel, nextLabel } from "@shared/updatePlan";
import { useAppNavigation, type SettingsView } from "./appHistory";
import { AppUpdateSettings, type AppUpdateInfo } from "./appUpdate";
import { Icons } from "./icons";
import { NoticeSettings } from "./NoticeSettings";
import { listOfflineWorks, type PcConnectionStatus } from "./pcApi";
import { PcConnectionSettings } from "./PcConnectionSettings";
import { ProviderMark } from "@shared/ui/ProviderMark";
import type { ReaderBehavior, ReaderType } from "./readerPrefs";
import { readerThemeLabel, ReaderBehaviorControls, ReaderTypeControls, Toggle } from "./ReaderSettings";
import { readingSyncEnabled, sendReading, setReadingSyncEnabled } from "./readingSync";
import { SettingChoice, SettingGroup, SettingLink } from "./SettingRows";
import { useUpdateCheck } from "./useSaveRequests";

type Props = {
  view: SettingsView | undefined;
  status: PcConnectionStatus | null;
  onStatusChange: (status: PcConnectionStatus) => void;
  savedRevision: number;
  onShowUpdates: () => void;
  onShowOffline: () => void;
  readerType: ReaderType;
  onReaderType: (patch: Partial<ReaderType>) => void;
  readerBehavior: ReaderBehavior;
  onReaderBehavior: (patch: Partial<ReaderBehavior>) => void;
  onResetReader: () => void;
  onPreview: () => void;
  appearance: "auto" | "light" | "dark";
  onAppearance: (value: "auto" | "light" | "dark") => void;
  pagingMode: "auto" | "pages";
  onPagingMode: (value: "auto" | "pages") => void;
  continueShelf: "show" | "hide";
  onContinueShelf: (value: "show" | "hide") => void;
  appUpdate: AppUpdateInfo | null;
  onAppUpdate: (info: AppUpdateInfo) => void;
  updateOpened: number;
};

const VIEW_TITLE: Record<SettingsView, string> = { server: "サーバーとの接続", type: "文字と背景", behavior: "読み方とページ送り" };

/** 設定。よく変えるものはその場で、項目の多いものは一つ奥の画面で変える。 */
export function SettingsPage(props: Props) {
  const navigation = useAppNavigation();
  const { view, readerType, readerBehavior } = props;
  if (!view) return <SettingsHome {...props} />;
  return <div className="settings-page">
    <div className="settings-head"><button type="button" className="icon-button" aria-label="設定に戻る" onClick={() => { navigation.back(); }}><Icons.back aria-hidden="true" /></button><h1 className="settings-title">{VIEW_TITLE[view]}</h1></div>
    {view === "server" && <PcConnectionSettings status={props.status} onStatusChange={props.onStatusChange} />}
    {view === "type" && <section className="settings-card"><ReaderTypeControls value={readerType} onChange={props.onReaderType} /><div className="settings-actions"><button type="button" className="secondary-button" onClick={props.onResetReader}>初期値に戻す</button><button type="button" className="secondary-button" onClick={props.onPreview}>表示サンプルで試す</button></div></section>}
    {view === "behavior" && <section className="settings-card"><ReaderBehaviorControls value={readerBehavior} onChange={props.onReaderBehavior} /></section>}
  </div>;
}

function serverState(status: PcConnectionStatus | null): { text: string; tone?: "ok" | "warn" } {
  if (!status?.paired) return { text: "登録すると、サーバーのライブラリを読めます" };
  if (status.reachable) return { text: "接続中", tone: "ok" };
  if (status.issue === "local_network") return { text: "端末が接続を止めています", tone: "warn" };
  if (status.issue === "no_library") return { text: "登録済み・ライブラリがまだありません", tone: "warn" };
  return { text: "未接続", tone: "warn" };
}

function SettingsHome({ status, savedRevision, onShowUpdates, onShowOffline, readerType, readerBehavior, appearance, onAppearance, pagingMode, onPagingMode, continueShelf, onContinueShelf, appUpdate, onAppUpdate, updateOpened }: Props) {
  const { push } = useAppNavigation();
  const open = (view: SettingsView) => push({ page: { name: "settings", view }, reader: null });
  const [syncReading, setSyncReading] = useState(readingSyncEnabled);
  const { data: check } = useUpdateCheck();
  const saved = useQuery({ queryKey: ["offline-works", savedRevision], queryFn: listOfflineWorks, staleTime: Infinity });
  const server = serverState(status);
  return <div className="settings-page settings-home">
    <h1 className="settings-title">設定</h1>
    <div className="settings-columns">
      <div>
        <SettingGroup title="サーバーとの接続">
          <SettingLink title={status?.paired ? hostOf(status.url) : "サーバーに登録"} detail={server.text} tone={server.tone} onClick={() => open("server")} />
          {status?.paired && <Toggle label="読書位置の同期" help="ほかの端末で読んだ続きから開きます" checked={syncReading} onChange={(on) => { setReadingSyncEnabled(on); setSyncReading(on); if (on) void sendReading(); }} />}
        </SettingGroup>
        {check && check.schedules.length > 0 && <SettingGroup title="自動保存" note="変更は、このサーバーを使うすべての端末に反映されます。">
          {check.schedules.map(({ plan, nextNewWorks }) => <SettingLink key={plan.source} icon={<ProviderMark provider={plan.source} compact />} title={providerLabel(plan.source)}
            detail={check.enabled ? [hoursLabel(plan.newWorksHours), nextLabel(nextNewWorks)].filter(Boolean).join("・") : "停止中"} onClick={onShowUpdates} />)}
        </SettingGroup>}
        <SettingGroup title="端末内の作品">
          <SettingLink title={saved.data ? `${formatNumber(saved.data.length)}作品` : "端末内の作品"} detail="サーバーに届かない時も読めます" onClick={onShowOffline} />
        </SettingGroup>
        <NoticeSettings connected={status?.paired === true} />
      </div>
      <div>
        <SettingGroup title="読書">
          <SettingLink title="文字と背景" value={`${READER_FONTS[readerType.fontFamily].label}・${readerType.fontSize}px・${readerThemeLabel(readerType.readerTheme)}`} onClick={() => open("type")} />
          <SettingLink title="読み方とページ送り" value={readerBehavior.layout === "continuous" ? "つなげて読む" : "ページごと"} onClick={() => open("behavior")} />
        </SettingGroup>
        <SettingGroup title="表示">
          <SettingChoice label="テーマ" name="アプリのカラーテーマ" value={appearance} options={THEME_CHOICES.map(({ value, label }) => [value, label] as const)} onChange={onAppearance} />
          <SettingChoice label="作品一覧の続き" name="一覧の読み込み方" value={pagingMode} options={[["auto", "続けて表示"], ["pages", "ページ番号"]]} onChange={onPagingMode} />
          {pagingMode === "pages" && <p className="settings-help">関連度順の検索は自動で続きを読み込みます。ページ番号は先頭251ページまで選べます。</p>}
          <Toggle label="「続きを読む」を表示" help="消しても、読みかけの作品はサイドバーの「読みかけ」から開けます" checked={continueShelf === "show"} onChange={(on) => onContinueShelf(on ? "show" : "hide")} />
        </SettingGroup>
        <AppUpdateSettings info={appUpdate} onInfo={onAppUpdate} opened={updateOpened} />
      </div>
    </div>
  </div>;
}

function hostOf(url: string | null): string {
  try { return new URL(url!).host; } catch { return "サーバー"; }
}
