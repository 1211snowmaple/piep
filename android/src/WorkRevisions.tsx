import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { formatDateNumeric, formatNumber } from "@shared/format";
import { compareRevisionMetadata, type MetadataChange } from "@shared/revisionMetadataDiff";
import { compactTextDiff, createTextDiff, type DisplayDiffPart } from "@shared/textDiff";
import { useTextDiff } from "@shared/useTextDiff";
import { Icons } from "./icons";
import { pcErrorMessage, type PcMetadata, type PcWork } from "./pcApi";
import { Sheet } from "./Sheet";
import { connectedShelf, connectedShelfKey, NO_SHELF, shelfRevision } from "./shelf";
import { useAppNavigation } from "./appHistory";

type Version = PcMetadata["versions"][number];

/** 作品の詳細の「履歴」。改稿が無い作品には出さない。 */
export function WorkRevisions({ work, versions }: { work: PcWork; versions: Version[] }) {
  const navigation = useAppNavigation();
  const [compared, setCompared] = useState<Version | null>(null);
  const ordered = [...versions].sort((a, b) => b.version - a.version);
  const before = (version: Version) => ordered.find((other) => other.version < version.version);
  if (ordered.length < 2) return null;
  const read = (version: Version) => navigation.push({ reader: { kind: "online", work, version: version.version }, detail: null });
  return <section className="detail-section">
    <h2>履歴</h2>
    <ul className="revision-list">
      {ordered.map((version, index) => <li key={version.snapshotId}>
        <span><b>第{version.version}版{index === 0 && <em>{work.edited ? "取得元の最新" : "最新"}</em>}</b><small>{formatDateNumeric(version.savedAt)}保存{version.textLength !== null && `・${formatNumber(version.textLength)}字`}</small></span>
        {before(version) && <button type="button" className="quiet-button" aria-label={`第${version.version}版の変更`} onClick={() => setCompared(version)}>変更</button>}
        {(index > 0 || work.edited) && <button type="button" className="quiet-button" aria-label={`第${version.version}版を読む`} onClick={() => read(version)}>読む</button>}
      </li>)}
    </ul>
    {compared && <RevisionSheet work={work} before={before(compared)!} after={compared} onClose={() => setCompared(null)} />}
  </section>;
}

function useRevision(work: PcWork, version: Version) {
  return useQuery({
    queryKey: ["revision", connectedShelfKey(), work.id, version.snapshotId],
    queryFn: () => {
      const library = connectedShelf();
      if (!library) throw NO_SHELF;
      return shelfRevision(library, work.id, version.snapshotId);
    },
    staleTime: Infinity,
  });
}

/** 二つの版の違い。比べるのは端末の中で行う。 */
function RevisionSheet({ work, before, after, onClose }: { work: PcWork; before: Version; after: Version; onClose: () => void }) {
  const left = useRevision(work, before);
  const right = useRevision(work, after);
  const error = left.error ?? right.error;
  const ready = left.data && right.data;
  const { diff, pending } = useTextDiff(left.data?.text ?? null, right.data?.text ?? "");
  const metadata = useMemo(() => left.data && right.data ? compareRevisionMetadata(left.data.metadata, right.data.metadata) : null, [left.data, right.data]);
  const parts = useMemo(() => diff?.changed ? compactTextDiff(diff.parts) : [], [diff]);
  const content = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState(-1);
  // 変わらない文章に挟まれた、削除と追加の連なりを一つの変更とする。
  const { hunks, total } = useMemo(() => {
    let count = 0;
    let previous = false;
    const hunks = parts.map((part) => {
      const changed = part.kind === "added" || part.kind === "removed";
      if (changed && !previous) count += 1;
      previous = changed;
      return changed ? count - 1 : -1;
    });
    return { hunks, total: count };
  }, [parts]);
  const go = (next: number) => {
    setCurrent(next);
    content.current?.querySelector(`[data-hunk="${next}"]`)?.scrollIntoView({ block: "center" });
  };
  const comparable = left.data?.text !== null && right.data?.text !== null;

  return <Sheet title={`第${before.version}版から第${after.version}版への変更`} className="revision-sheet" onClose={onClose} footer={total > 0 && <div className="revision-steps" role="group" aria-label="変更を順に見る">
    <button type="button" className="icon-button" aria-label="前の変更" disabled={current <= 0} onClick={() => go(current - 1)}><Icons.up aria-hidden="true" /></button>
    <span aria-live="polite">{current < 0 ? `変更 ${formatNumber(total)}か所` : `${formatNumber(current + 1)} / ${formatNumber(total)}`}</span>
    <button type="button" className="icon-button" aria-label="次の変更" disabled={current === total - 1} onClick={() => go(current + 1)}><Icons.down aria-hidden="true" /></button>
  </div>}>
    {error ? <div className="revision-state" role="alert"><p>{pcErrorMessage(error)}</p><button type="button" className="quiet-button" onClick={() => { if (left.error) void left.refetch(); if (right.error) void right.refetch(); }}>再試行</button></div>
      : !ready || pending ? <p className="revision-state" role="status">変更を調べています</p>
        : <div className="revision-changes" ref={content}>
          <section aria-label="本文の変更">
            <h3>本文{diff?.changed && <span><ins>+{formatNumber(diff.addedCharacters)}字</ins><del>−{formatNumber(diff.removedCharacters)}字</del></span>}</h3>
            {diff?.changed ? <div className="revision-text">{parts.map((part, index) => <DiffPart key={index} part={part} hunk={hunks[index]} current={hunks[index] === current} />)}</div>
              : <p className="revision-none">{comparable ? "変更はありません" : "一方の版に本文が保存されていないため、比べられません"}</p>}
          </section>
          {metadata!.fields.map((field) => <FieldChange key={field.label} field={field} />)}
          {metadata!.assets.length > 0 && <section aria-label="画像・添付の変更"><h3>画像・添付</h3><ul className="revision-assets">{metadata!.assets.map((asset) => <li key={asset.key}><span>{asset.kind === "cover" ? "表紙" : (asset.after ?? asset.before)!.label}</span><small>{ASSET_CHANGE[asset.change]}</small></li>)}</ul></section>}
          {metadata!.unknown.length > 0 && <p className="revision-none">{metadata!.unknown.join("・")}は、一方の版に記録が無いため比べられません</p>}
        </div>}
  </Sheet>;
}

const ASSET_CHANGE = { added: "追加", removed: "削除", changed: "変更", availability: "保存の状態が変化" };

function FieldChange({ field }: { field: MetadataChange }) {
  const date = field.label.endsWith("日時");
  const before = date ? formatDateNumeric(field.before) : field.before;
  const after = date ? formatDateNumeric(field.after) : field.after;
  const parts = useMemo(() => createTextDiff(before, after).parts, [before, after]);
  return <section aria-label={`${field.label}の変更`}><h3>{field.label}</h3><div className="revision-text">{date || field.label === "タグ"
    ? <><del className="revision-part">{before || "なし"}</del><br /><ins className="revision-part">{after || "なし"}</ins></>
    : parts.map((part, index) => <DiffPart key={index} part={part} />)}</div></section>;
}

function DiffPart({ part, hunk, current }: { part: DisplayDiffPart; hunk?: number; current?: boolean }) {
  if (part.kind === "omitted") return <span className="revision-omitted">変更なし {formatNumber(part.characters)}字</span>;
  if (part.kind === "equal") return <span>{part.value}</span>;
  const Tag = part.kind === "added" ? "ins" : "del";
  return <Tag className="revision-part" data-hunk={hunk} data-current={current || undefined}>{part.value}</Tag>;
}
