import { useState } from "react";
import { providerLabel } from "@shared/brand/providers";
import { formatDate } from "@shared/format";
import type { MobileWorkNote } from "@shared/mobileApi";
import { Icons } from "./icons";
import type { PcWork } from "./pcApi";
import { useSaveActions } from "./saveJobs";
import { useSaveRequests } from "./useSaveRequests";

const NOTE_TITLE: Record<string, string> = { synopsis: "あらすじ", recap: "前回のあらすじ" };

/** AI が作ったことと、いつ作ったか。 */
export function NoteSource({ note }: { note: MobileWorkNote }) {
  return <p className="work-note__date">AIが{formatDate(note.createdAt)}に作成</p>;
}

/** デスクトップ版で作った覚え書き。結末に触れることがあるので、開くまで中身を見せない。携帯では作らず、読むだけ。 */
export function WorkNote({ note }: { note: MobileWorkNote }) {
  return <details className="work-note">
    <summary><span>{NOTE_TITLE[note.kind] ?? "覚え書き"}</span><small>AIが作成</small><Icons.expand aria-hidden="true" /></summary>
    <p>{note.text}</p>
    <NoteSource note={note} />
  </details>;
}

/** 要確認になった理由。消えた作品でも、保存した版は読めることを先に伝える。 */
export function WorkHold({ source, hold }: { source: string; hold: string }) {
  const text = hold === "unavailable" ? `${providerLabel(source)}で見つかりません。保存した版は読めます`
    : hold === "restricted" ? `${providerLabel(source)}で閲覧が制限されています。保存した版は読めます`
      : hold === "incomplete" ? "一部を保存できていません"
        : "前回の確認で取得できませんでした。保存した版は読めます";
  return <div className="detail-missing" role="status"><Icons.warning aria-hidden="true" /><p>{text}</p></div>;
}

/** 保存できていない画像がある知らせ。もう一度取りに行くのはサーバーで、許可のある端末だけが頼める。 */
export function MissingImages({ work, count }: { work: PcWork; count: number }) {
  const { data } = useSaveRequests();
  const actions = useSaveActions(() => {});
  const [asked, setAsked] = useState(false);
  const waiting = asked || data?.items.some((item) => item.source === work.source && item.sourceId === work.sourceId && (item.status === "accepted" || item.status === "saving"));
  return <div className="detail-missing" role="status">
    <Icons.warning aria-hidden="true" /><p>画像 {count}枚が未保存です</p>
    {data?.allowed && <button type="button" className="quiet-button" disabled={waiting || actions.busy} onClick={() => { setAsked(true); void actions.retry([work]).finally(() => setAsked(false)); }}>{waiting ? "取得中" : "画像を再取得"}</button>}
  </div>;
}
