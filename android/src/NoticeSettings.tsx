import { noticeBridge, useNoticeStatus, type NoticeStatus } from "./notices";
import { useState } from "react";
import { AppUpdateNoticeChoice } from "./appUpdate";
import { Toggle } from "./ReaderSettings";
import { SettingGroup, SettingLink } from "./SettingRows";

function stateText({ enabled, allowed, checkedAt, issue }: NoticeStatus, connected: boolean): string {
  if (!enabled) return "アプリを閉じていても届きます。";
  if (!allowed) return "端末の設定で、このアプリの通知が切られています。";
  if (!connected) return "サーバーに登録すると受け取れます。";
  if (issue === "notices_unavailable") return "接続先のサーバーを新しい版にすると受け取れます。";
  if (issue === "local_network") return "端末がサーバーへの接続を止めています。「サーバーとの接続」で許可すると受け取れます。";
  if (issue) return "前回はサーバーに確かめられませんでした。次の回にもう一度確かめます。";
  if (!checkedAt) return "サーバーに確かめています。";
  return `最後に確かめたのは ${new Date(checkedAt).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} です。`;
}

/** アプリを閉じている間に、サーバーの知らせを受け取るかを選ぶ。 */
export function NoticeSettings({ connected }: { connected: boolean }) {
  const [status, refresh] = useNoticeStatus();
  const [asked, setAsked] = useState(false);
  const bridge = noticeBridge();
  if (!bridge || !status) return null;
  const { enabled, allowed } = status;
  const turn = (on: boolean) => {
    if (on === enabled) return;
    setAsked(on);
    if (on) bridge.turnOn(); else bridge.turnOff();
    refresh();
  };
  // 入れようとして OS に断られたとき。許可の画面は、二度断ると出なくなる。
  const refused = !enabled && !allowed && asked;
  return <SettingGroup title="通知">
    <Toggle label="サーバーからの知らせ" help="保存の結果と、自動保存した新しい作品" checked={enabled} onChange={turn} />
    <p className="settings-help" role="status">{refused ? "受け取るには、端末の設定でこのアプリの通知を許可してください。" : stateText(status, connected)}</p>
    <AppUpdateNoticeChoice />
    <SettingLink title="端末の通知の設定" onClick={() => bridge.openSettings()} />
  </SettingGroup>;
}
