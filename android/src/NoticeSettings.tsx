import { noticeBridge, useNoticeStatus, type NoticeStatus } from "./notices";
import { useState } from "react";

function stateText({ enabled, allowed, checkedAt, issue }: NoticeStatus, connected: boolean): string {
  if (!enabled) return "今は受け取りません。";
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
  return <section className="settings-card">
    <div className="setting-title"><div><h2>サーバーからの知らせ</h2><p>頼んだ保存の結果と、サーバーが見つけて保存した新しい作品を知らせます。アプリを閉じていても届きますが、時間がかかることがあります。</p></div></div>
    <div className="setting-choice"><span>知らせ</span><div role="group" aria-label="サーバーからの知らせ">
      <button type="button" className={enabled ? "selected" : ""} aria-pressed={enabled} onClick={() => turn(true)}>受け取る</button>
      <button type="button" className={enabled ? "" : "selected"} aria-pressed={!enabled} onClick={() => turn(false)}>受け取らない</button>
    </div></div>
    <p className="settings-help" role="status">{refused ? "受け取るには、端末の設定でこのアプリの通知を許可してください。" : stateText(status, connected)}</p>
    <div className="settings-actions"><button type="button" className="secondary-button" onClick={() => bridge.openSettings()}>端末の通知の設定</button></div>
  </section>;
}
