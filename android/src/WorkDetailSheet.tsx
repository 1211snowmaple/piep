import { useQuery } from "@tanstack/react-query";
import { Icons } from "./icons";
import { getPcMetadata, type OfflineWork, type PcWork } from "./pcApi";
import { useReadingMark } from "./readingMarks";
import { Sheet } from "./Sheet";
import { WorkFront } from "./WorkFront";

/**
 * 作品の詳細。一覧の上に重ね、本文は開かない。
 *
 * カードを押すと本文まで続く画面へ移るので、長押しと「作品の詳細」は、読まずに確かめるための面にする。
 * 中身は扉と同じ部品で、読むと決めたら下のボタンから本文へ進む。
 */
export function WorkDetailSheet({ work, snapshot, onRead, onSaved, onClose }: {
  work: PcWork;
  /** 端末に保存した作品として開いたとき。 */
  snapshot?: OfflineWork;
  onRead: () => void;
  onSaved: () => void;
  onClose: () => void;
}) {
  const metadata = useQuery({ queryKey: ["metadata", work.id], queryFn: () => getPcMetadata(work.id), enabled: !snapshot }).data ?? null;
  const mark = useReadingMark(work);
  const midway = mark !== undefined && mark !== "finished";
  return <Sheet title="作品の詳細" className="detail-sheet" onClose={onClose} footer={<button type="button" className="primary-button" onClick={onRead}><Icons.read aria-hidden="true" />{midway ? "続きを読む" : "読む"}</button>}>
    <WorkFront work={work} metadata={metadata} snapshot={snapshot} onSaved={onSaved} onRemoved={() => { onSaved(); onClose(); }} />
  </Sheet>;
}
