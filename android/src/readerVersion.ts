import type { PcMetadata } from "./pcApi";

export function readerMetadataForVersion(metadata: PcMetadata, selected: number | null): PcMetadata {
  if (selected === null) return metadata;
  const version = metadata.versions.find((entry) => entry.version === selected);
  if (!version) throw new Error("指定された版がありません");
  return { ...metadata, work: { ...metadata.work, currentVersion: version.version, snapshotId: version.snapshotId, textLength: version.textLength ?? 0, edited: false, editId: null } };
}
