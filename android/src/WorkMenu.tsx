import { ConfirmSheet } from "./ConfirmSheet";
import { useState } from "react";
import { CollectSheet } from "./CollectSheet";
import { EpubSheet } from "./EpubSheet";
import { Icons } from "./icons";
import { isShelvedReading } from "./localReading";
import { deleteOfflineWork, pcErrorMessage, type PcWork } from "./pcApi";
import { useReadingMark } from "./readingMarks";
import { forgetReading } from "./recentReading";
import { showNotice } from "./editNotice";
import { Sheet } from "./Sheet";
import { WorkWatchItem } from "./WatchButton";
import type { SavedState } from "./WorkCard";

/**
 * カードの「その他」。毎回は使わない操作を、字を付けて一か所に集める。
 * カードの外に描く。中に描くと、面の上の操作までカードを押したことになる。
 */
export function WorkMenu({ work, online, editable, saved, onDetail, onSaved, onClose }: {
  work: PcWork;
  /** サーバーにつながった棚のカード。EPUB と端末への保存が使える。 */
  online: boolean;
  /** コレクションを変えてよい端末。 */
  editable: boolean;
  saved: SavedState | null;
  /** 作品の先頭（扉）を開く。作品の画面から開いたときは渡さない。そこでは更新監視とコレクションを扉に直接出している。 */
  onDetail?: () => void;
  onSaved?: () => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState<"menu" | "collect" | "epub" | "delete">("menu");
  const [busy, setBusy] = useState(false);
  const mark = useReadingMark(work);
  if (step === "collect") return <CollectSheet works={[work]} onClose={onClose} />;
  if (step === "epub") return <EpubSheet target={{ kind: "work", targetId: work.id, title: work.title }} onClose={onClose} />;

  const remove = async () => {
    setBusy(true);
    try {
      await deleteOfflineWork(work);
      showNotice("端末から削除しました", false);
      onSaved?.();
      onClose();
    } catch (error) { setBusy(false); showNotice(pcErrorMessage(error)); }
  };
  if (step === "delete") return <ConfirmSheet title="端末から削除" action={busy ? "削除中…" : "端末から削除"} busy={busy} onClose={onClose} onConfirm={() => void remove()}>「{work.title}」の端末に保存したデータだけを削除します。サーバーのライブラリの作品と、読んだ位置は残ります。</ConfirmSheet>;

  /** 面を閉じてから動かす。詳細を開く時に、面の後片付けが焦点を奪わないようにする。 */
  const then = (run: () => void) => () => { onClose(); run(); };
  return <Sheet title={work.title} className="selection-more work-menu" onClose={onClose}>
    {onDetail && <button type="button" onClick={then(onDetail)}><Icons.workDetail aria-hidden="true" />作品の詳細</button>}
    {online && onDetail && <WorkWatchItem work={work} onDone={onClose} />}
    {editable && onDetail && <button type="button" onClick={() => setStep("collect")}><Icons.collection aria-hidden="true" />コレクションに追加</button>}
    {online && <button type="button" onClick={() => setStep("epub")}><Icons.epub aria-hidden="true" />EPUBを書き出す</button>}
    {(isShelvedReading(work) || mark === "reading") && <button type="button" onClick={then(() => { void forgetReading([work]).then(() => showNotice("読書中から外しました", false)); })}><Icons.hide aria-hidden="true" />読書中から外す</button>}
    {mark === "finished" && <button type="button" onClick={then(() => { void forgetReading([work]).then(() => showNotice("未読に戻しました", false)); })}><Icons.undo aria-hidden="true" />未読に戻す</button>}
    {saved && onSaved && <button type="button" data-tone="danger" onClick={() => setStep("delete")}><Icons.delete aria-hidden="true" />端末から削除</button>}
  </Sheet>;
}
