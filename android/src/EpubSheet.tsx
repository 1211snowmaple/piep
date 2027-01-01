import { ConfirmSheet } from "./ConfirmSheet";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { formatBytes, formatNumber } from "@shared/format";
import { showNotice } from "./editNotice";
import { cancelEpubDownload, deleteEpub, downloadEpub, loadEpubOptions, openEpub, orderEpub, removeEpub, saveEpubToFolder, shareEpub, useEpubDownloads, type EpubItem, type EpubOptions, type EpubTarget } from "./epubs";
import { Chips } from "./FilterSheet";
import { Icons } from "./icons";
import { pcErrorMessage } from "./pcApi";
import { JobRow } from "./saveJobs";
import { Sheet } from "./Sheet";

/** 作品かコレクションを、サーバーで EPUB にする。端末では作らず、出来た本を受け取る。 */
export function EpubSheet({ target, onClose }: { target: EpubTarget; onClose: () => void }) {
  const client = useQueryClient();
  const [options, setOptions] = useState<EpubOptions>(loadEpubOptions);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const set = (patch: Partial<EpubOptions>) => setOptions((old) => ({ ...old, ...patch }));
  const collection = target.kind === "collection";
  const send = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await orderEpub(client, target, options);
      showNotice("EPUBの書き出しを始めました", false);
      onClose();
    } catch (error) { setProblem(pcErrorMessage(error)); setBusy(false); }
  };

  return <Sheet title="EPUBを書き出す" onClose={onClose} footer={<button type="button" className="primary-button epub-send" disabled={busy} onClick={() => void send()}>書き出す</button>}>
    {problem && <p className="inline-alert" role="alert">{problem}</p>}
    <p className="epub-target">{target.title}</p>
    <Chips label="テンプレート" value={options.template} options={[{ id: "auto", label: collection ? "自動" : "自動（取得元に合わせる）" }, { id: "default", label: "標準" }, { id: "pixiv", label: "pixiv 小説" }, { id: "fanbox", label: "FANBOX 投稿" }]} onChange={(template) => set({ template })} />
    <Chips label="文字の向き" value={options.writingMode ?? "template"} options={[{ id: "template", label: "テンプレートに従う" }, { id: "vertical", label: "縦書き" }, { id: "horizontal", label: "横書き" }]} onChange={(mode) => set({ writingMode: mode === "template" ? null : mode })} />
    <Chips label="画像" value={options.shrinkImages ? "shrink" : "original"} options={[{ id: "original", label: "元の画質" }, { id: "shrink", label: "縮小" }]} onChange={(value) => set({ shrinkImages: value === "shrink" })} />
    <p className="save-note">サーバーで書き出します。終わると「保存」の画面からダウンロードできます。</p>
  </Sheet>;
}

const until = (at: number) => { const day = new Date(at); return `${day.getMonth() + 1}月${day.getDate()}日まで保管`; };

/** 書き出しの一行。作成中・受け取り待ち・ダウンロード中・受け取り済み・期限切れと失敗で、右の操作だけが変わる。 */
export function EpubRow({ item }: { item: EpubItem }) {
  const client = useQueryClient();
  const downloads = useEpubDownloads();
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const { server: book, downloaded } = item;
  const received = downloads.get(item.requestId);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try { await work(); } catch (error) { showNotice(pcErrorMessage(error)); } finally { setBusy(false); }
  };
  const row = { icon: <Icons.epub aria-hidden="true" />, title: item.title };
  const clear = <button type="button" className="icon-button job-clear" aria-label={`${item.title}を一覧から消す`} disabled={busy} onClick={() => void run(() => removeEpub(client, item.requestId))}><Icons.cancel aria-hidden="true" /></button>;

  if (received !== undefined && book) return <JobRow {...row} state="ダウンロード中" tone="busy" detail={`${formatBytes(received)} / ${formatBytes(book.size)}`} progress={received / book.size}
    action={<button type="button" className="danger-button" onClick={() => cancelEpubDownload(item.requestId)}>中止</button>} />;
  if (downloaded) return <>
    <JobRow {...row} state="ダウンロードしました" tone="saved" detail={formatBytes(downloaded.size)} action={<button type="button" className="secondary-button" onClick={() => setOpened(true)}>開く</button>} />
    {opened && <EpubActions item={item} onClose={() => setOpened(false)} />}
  </>;
  if (!book) return null;
  if (book.status === "ready") {
    const left = [book.missing > 0 && `未保存の${formatNumber(book.missing)}作品を除外`, book.skippedImages > 0 && `画像${formatNumber(book.skippedImages)}枚を除外`].filter(Boolean).join("・");
    return <JobRow {...row} state={until(book.readyUntil!)} tone="saved" detail={left || formatBytes(book.size)} action={<><button type="button" className="secondary-button" onClick={() => void downloadEpub(client, book)}>ダウンロード</button>{clear}</>} />;
  }
  if (book.status === "failed" || book.status === "expired") return <JobRow {...row} state={book.status === "failed" ? "書き出せませんでした" : "受け取り期限切れ"} tone={book.status === "failed" ? "failed" : undefined}
    action={<><button type="button" className="secondary-button" disabled={busy} onClick={() => void run(() => orderEpub(client, book, { template: book.template, writingMode: book.writingMode, shrinkImages: book.shrinkImages }))}>書き出し直す</button>{clear}</>} />;
  const counted = book.status === "building" && book.total > 1;
  return <JobRow {...row} state={book.status === "building" ? "書き出し中" : "待機中"} tone="busy" detail={counted ? `${formatNumber(book.done)} / ${formatNumber(book.total)}作品` : null} progress={counted ? book.done / book.total : undefined}
    action={<button type="button" className="danger-button" disabled={busy} onClick={() => void run(() => removeEpub(client, item.requestId))}>中止</button>} />;
}

/** 受け取った本の渡し先。 */
function EpubActions({ item, onClose }: { item: EpubItem; onClose: () => void }) {
  const client = useQueryClient();
  const act = (work: () => void) => () => { onClose(); work(); };
  const [deleting, setDeleting] = useState(false);
  const remove = () => {
    onClose();
    void deleteEpub(client, item.requestId).catch((error: unknown) => showNotice(pcErrorMessage(error)));
  };
  if (deleting) return <ConfirmSheet title="端末から削除" action="端末から削除" onClose={onClose} onConfirm={remove}>「{item.title}」のEPUBを端末から削除します。サーバーのライブラリの作品は残ります。</ConfirmSheet>;
  return <Sheet title={item.title} className="lists-sheet" onClose={onClose} footer={<button type="button" className="danger-button epub-send" onClick={() => setDeleting(true)}>端末から削除</button>}>
    <button type="button" onClick={act(() => openEpub(item.requestId))}><Icons.read aria-hidden="true" /><span>ほかのアプリで開く</span></button>
    <button type="button" onClick={act(() => shareEpub(item.requestId))}><Icons.share aria-hidden="true" /><span>共有</span></button>
    <button type="button" onClick={act(() => saveEpubToFolder(item.requestId))}><Icons.openFolder aria-hidden="true" /><span>端末のフォルダーに保存</span></button>
  </Sheet>;
}
