import { Icons } from "./icons";
import { useAppNavigation } from "./appHistory";
import type { PcMetadata, PcWork } from "./pcApi";
import { ReaderContinuation } from "./ReaderContinuation";

/**
 * 読んでいる途中に開く面。次に読む作品を選び、読む版を切り替える。
 *
 * 表紙・概要・タグは本文の上の扉にあるので、ここには繰り返さない。どの作品を読んでいるかが分かる
 * 題と作者だけを上に置く。版は一覧の長さに埋もれないよう、面の下に止めておく。
 */
export function ReaderNextSheet({ work, versions, selectedVersion, latestEdited, offline, onVersion, onClose }: {
  work: PcWork;
  versions: PcMetadata["versions"];
  selectedVersion: number | null;
  latestEdited: boolean;
  offline: boolean;
  onVersion: (version: number | null) => void;
  onClose: () => void;
}) {
  const navigation = useAppNavigation();
  return <div className="reader-sheet-layer">
    <button className="reader-sheet-scrim" type="button" onClick={onClose} aria-label="次に読むを閉じる" />
    <aside className="reader-sheet reader-next-sheet" role="dialog" aria-modal="true" aria-label="次に読む">
      <span className="reader-sheet-grab" aria-hidden="true" />
      <header className="reader-sheet-header">
        <h2>次に読む</h2>
        <button type="button" className="reader-icon-button" onClick={onClose} aria-label="閉じる"><Icons.cancel aria-hidden="true" /></button>
      </header>
      <div className="reader-sheet-body">
        <div className="reader-now">
          <strong title={work.title}>{work.title}</strong>
          {navigation.canBrowseServer && work.authorId
            ? <button type="button" onClick={() => navigation.openEntity("person", work.source, work.authorId, work.authorName)}>{work.authorName}</button>
            : <span>{work.authorName}</span>}
        </div>
        <ReaderContinuation work={work} empty={<p className="reader-next-empty">次に読む候補はありません</p>} />
      </div>
      {!offline && (versions.length > 1 || latestEdited) && <footer className="reader-next-footer"><label className="reader-version-select">読む版<select aria-label="読む版" value={selectedVersion ?? "latest"} onChange={(event) => onVersion(event.target.value === "latest" ? null : Number(event.target.value))}>
        <option value="latest">最新版{latestEdited ? "（編集版）" : ""}</option>
        {[...versions].sort((a, b) => b.version - a.version).map((entry) => <option key={entry.version} value={entry.version}>第{entry.version}版（原文）</option>)}
      </select></label></footer>}
      {offline && <footer className="reader-next-footer"><p className="settings-help">端末に保存した第{work.currentVersion}版を表示しています。版の切り替えはオンラインで利用できます。</p></footer>}
    </aside>
  </div>;
}
