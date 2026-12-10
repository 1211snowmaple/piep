import { beforeEach, expect, it, vi } from "vitest";
import { runSingleCheck } from "./startSingleCheck";

const api = vi.hoisted(() => ({ start: vi.fn(), notify: vi.fn(), preview: false }));
vi.mock("@/services/ipc", () => ({ getIpc: () => ({ isPreview: api.preview }) }));
vi.mock("@mantine/notifications", () => ({ notifications: { show: api.notify } }));
vi.mock("@/services/updateJobApi", () => ({ startUpdateJobCommand: api.start }));
vi.mock("@/features/updates/updateSchedule", () => ({ loadSchedule: async () => ({ watchSaved: false }) }));
beforeEach(() => {
  api.preview = false;
  api.start.mockReset().mockResolvedValue({});
  api.notify.mockClear();
});

it("keeps the explicit work ID in the one-off check", async () => {
  const workId = "0195f1c2-0000-7000-8000-000000000001";
  await runSingleCheck({ kind: "work", workId, label: "題" });
  expect(api.start).toHaveBeenCalledWith({ scope: "work", mode: "check_only", workIds: [workId], adhocTargets: null, watchSaved: false });
});

it("keeps one-off author checks separate from the explicit work range", async () => {
  await runSingleCheck({ kind: "author", source: "pixiv", sourceKey: "77", label: "作者" });
  expect(api.start).toHaveBeenCalledWith({ scope: "author", mode: "check_only", workIds: null, adhocTargets: [{ targetType: "author", source: "pixiv", sourceKey: "77", displayName: "作者" }], watchSaved: false });
});

it("プレビューでは利用できる場所だけを案内し、確認が始まった扱いにしない", async () => {
  api.preview = true;
  const onStarted = vi.fn();
  await runSingleCheck({ kind: "series", source: "pixiv", sourceKey: "77", label: "シリーズ" }, onStarted);

  expect(api.start).not.toHaveBeenCalled();
  expect(onStarted).not.toHaveBeenCalled();
  expect(api.notify).toHaveBeenCalledExactlyOnceWith({ color: "gray", message: "デスクトップアプリでのみ実行できます" });
});
