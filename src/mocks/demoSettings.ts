import type { SearchIndexStatus } from "@/types/library";
import type { DesktopServerStatus } from "@/services/serverApi";
import { PREVIEW_ADVANCED_SPECS } from "./demoAdvancedSettings";
/** ブラウザプレビュー用の索引の様子。追いついた棚を見せる。 */
export const demoIndexStatus: SearchIndexStatus = {
  totalWorks: 1284,
  indexedWorks: 1284,
  pendingWorks: 0,
  isComplete: true,
  phase: "ready",
  semanticIndexedChunks: 4192,
  semanticIndexedWorks: 1284,
  semanticPendingWorks: 0,
  semanticEnabled: true,
  semanticModelReady: true,
  embeddingProvider: "DirectML (preview)",
  gpuEnabled: true,
  throughputPerSec: null,
};

export const demoServerStatus = {
  remote: null, connectionIssue: null, autoSend: false, hasUnsentChanges: false, autoSendWait: null,
  send: { running: false, phase: "idle", phaseStartedAt: null, filesTotal: 0, filesDone: 0, bytesTotal: 0, bytesDone: 0, message: null },
  lastSend: { finishedAt: null, publishedAt: null, works: null, filesAdded: null, error: null },
  lastReceived: { at: null, saved: 0, conflicts: 0, error: null },
  notices: false,
} satisfies DesktopServerStatus;

let advancedValues = Object.fromEntries(PREVIEW_ADVANCED_SPECS.map(({ key, default: value }) => [key, value]));

export function demoAdvancedSettings() {
  return structuredClone({ specs: PREVIEW_ADVANCED_SPECS, values: advancedValues });
}

export function updateDemoAdvancedSettings(values: Record<string, number>) {
  const next = Object.fromEntries(PREVIEW_ADVANCED_SPECS.map(({ key, label, min, max, default: defaultValue }) => {
    const value = values[key] ?? defaultValue;
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label}は ${min}〜${max} の範囲で入力してください`);
    return [key, value];
  }));
  advancedValues = next;
  return demoAdvancedSettings();
}
