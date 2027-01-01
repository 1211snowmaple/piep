import type { ReactNode } from "react";
import { Sheet } from "./Sheet";

/** 元に戻せない操作の確認。端末の確認の窓は言葉も色も選べないので使わない。 */
export function ConfirmSheet({ title, children, action, busy = false, onConfirm, onClose }: { title: string; children: ReactNode; action: string; busy?: boolean; onConfirm: () => void; onClose: () => void }) {
  return <Sheet title={title} className="selection-more" onClose={onClose} footer={<>
    <button type="button" className="secondary-button" onClick={onClose}>キャンセル</button>
    <button type="button" className="danger-button" disabled={busy} onClick={onConfirm}>{action}</button>
  </>}><p className="message">{children}</p></Sheet>;
}
