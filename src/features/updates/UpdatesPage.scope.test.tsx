import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { AppRouter } from "@/app/router";
import type { UpdateJobSnapshot, UpdateJobStatus } from "@/services/updateJobApi";
import { SHELF_SCOPE_LIMIT } from "@shared/updateJobLimits";
import { isUpdateJobActive } from "./updateJobs";

const mocks = vi.hoisted(() => ({
  start: vi.fn().mockResolvedValue(undefined),
  resume: vi.fn().mockResolvedValue(undefined),
  loadJobs: vi.fn(),
  activeSnapshot: null as UpdateJobSnapshot | null,
}));
vi.mock("@/services/dbApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/dbApi")>()),
  isTauriRuntime: () => true,
  listUpdateTargets: async () => [],
  listWatchGroups: async () => [],
}));
vi.mock("@/services/updateJobApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/updateJobApi")>()),
  countDismissedUpdateCandidatesCommand: async () => 0,
}));
vi.mock("./updateJobs", async (importOriginal) => {
  const original = await importOriginal<typeof import("./updateJobs")>();
  return {
    ...original,
    isUpdateJobActive: vi.fn(original.isUpdateJobActive),
    useUpdateJobs: () => ({ jobs: [], activeSnapshot: mocks.activeSnapshot, start: mocks.start, resume: mocks.resume, loadJobs: mocks.loadJobs }),
  };
});
vi.mock("./updateSchedule", async (importOriginal) => {
  const original = await importOriginal<typeof import("./updateSchedule")>();
  return { ...original, loadSchedule: async () => original.updateScheduleDefaults };
});
vi.mock("./useUpdateScheduler", () => ({ useUpdateJobNotifications: () => {} }));
vi.mock("./DeferredCandidatesPanel", () => ({ DeferredCandidatesPanel: () => null }));
import UpdatesPage from "./UpdatesPage";

beforeEach(() => {
  window.localStorage.clear();
  mocks.activeSnapshot = null;
});

const renderPage = () => render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AppRouter><UpdatesPage /></AppRouter></QueryClientProvider></MantineProvider>);

it("監視中の作品では、表示どおり改稿を確認する依頼を送る", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  window.location.hash = "#/updates";
  render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AppRouter><UpdatesPage /></AppRouter></QueryClientProvider></MantineProvider>);
  fireEvent.click(screen.getByRole("combobox", { name: "確認する対象" }));
  fireEvent.click(await screen.findByRole("option", { name: "監視中の作品" }));
  expect(screen.getByRole("radio", { name: "改稿も" })).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "確認を開始" }));
  await waitFor(() => expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ scope: "work", newWorksOnly: false })));
});

it("選んだ内容と処理方法は、画面を開き直しても残る", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  window.location.hash = "#/updates";
  const first = renderPage();
  fireEvent.click(screen.getByRole("radio", { name: "改稿も" }));
  fireEvent.click(screen.getByRole("radio", { name: "自動保存" }));
  first.unmount();

  renderPage();
  expect(screen.getByRole("radio", { name: "改稿も" })).toBeChecked();
  expect(screen.getByRole("radio", { name: "自動保存" })).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "確認を開始" }));
  await waitFor(() => expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ scope: "all", mode: "auto_save", newWorksOnly: false })));
});

it("覚えていた監視グループが消えていたら、すべての監視対象に戻す", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  window.location.hash = "#/updates";
  window.localStorage.setItem("piep.updates.check-choices", JSON.stringify({ scope: "group:gone", mode: "check_only", depth: "new" }));
  renderPage();
  await waitFor(() => expect(screen.getByRole("combobox", { name: "確認する対象" })).toHaveValue("すべての監視対象"));
});

const jobStatuses = {
  queued: true, running: true, canceling: true, paused: false,
  auth_required: false, canceled: false, completed: false, failed: false,
} satisfies Record<UpdateJobStatus, boolean>;

it("一時停止した確認先だけを飛ばして、同じジョブを再開する", () => {
  window.location.hash = "#/updates";
  mocks.activeSnapshot = {
    jobId: "job", status: "paused", scope: "all", mode: "check_only",
    totals: 2, processed: 0, candidateCount: 0, savedCount: 0, errorCount: 0,
    activeLabel: "ホメロスの一覧を確認できません",
    skippableItem: { id: 42, title: "ホメロス" },
    startedAt: "2026-11-25T00:00:00Z", updatedAt: "2026-11-25T00:00:00Z",
    finishedAt: null, candidates: [], logs: [], nextCandidateCursor: null, previousLogCursor: null,
  };
  renderPage();
  fireEvent.click(screen.getByRole("button", { name: "この対象をスキップ" }));
  expect(mocks.resume).toHaveBeenCalledWith("job", false, 42);
});

it.each(Object.entries(jobStatuses))("状態が %s のとき、共通の稼働判定で確認開始を制御する", (status, active) => {
  window.location.hash = "#/updates";
  mocks.activeSnapshot = {
    jobId: "job", status: status as UpdateJobStatus, scope: "all", mode: "check_only",
    totals: 0, processed: 0, candidateCount: 0, savedCount: 0, errorCount: 0,
    activeLabel: null, startedAt: "2026-11-25T00:00:00Z", updatedAt: "2026-11-25T00:00:00Z",
    finishedAt: null, candidates: [], logs: [], nextCandidateCursor: null, previousLogCursor: null,
  };
  renderPage();
  const start = screen.getByRole("button", { name: "確認を開始" });
  expect(start).toHaveProperty("disabled", active);
  expect(isUpdateJobActive).toHaveBeenCalledWith(status);
});

it.each([
  ["favorite", "お気に入りの作品"],
  ["reading", "読みかけの作品"],
])("範囲が %s のとき、選択欄と注意書きに共通の上限を表示する", async (scope, label) => {
  window.location.hash = "#/updates";
  window.localStorage.setItem("piep.updates.check-choices", JSON.stringify({ scope }));
  renderPage();
  expect(await screen.findByRole("status")).toHaveTextContent(`この確認では最大${SHELF_SCOPE_LIMIT}件を対象にします。${SHELF_SCOPE_LIMIT + 1}件目以降は含まれません。`);
  expect(screen.getByRole("combobox", { name: "確認する対象" })).toHaveValue(`${label}（最大${SHELF_SCOPE_LIMIT}件）`);
});
