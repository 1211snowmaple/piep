import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ServerBackupList } from "@/lib/serverBackup";
import { adminApi, ApiFailure, type AdminStatus } from "../api";
import { ReauthProvider } from "../shared";
import { LibraryPage } from "./LibraryPage";

afterEach(() => vi.restoreAllMocks());

const list: ServerBackupList = {
  folder: "D:\\piep\\shelf-backups", defaultFolder: true, sameDrive: true, unreachable: false, freeBytes: 4e11,
  copies: [{ name: "2026-12-31-061500", at: "2026-12-31T06:15:00", works: 20, addedBytes: 1024 }, { name: "2026-12-30-061500", at: "2026-12-30T06:15:00", works: null, addedBytes: null }],
};

function show(overrides: Partial<AdminStatus> = {}) {
  const status = {
    version: "0.50.0", devices: [], shelf: { libraryId: "0190", syncEpoch: "0191", works: "20" },
    backup: { enabled: true, time: "06:15", keep: 7, weekly: 4, running: false, lastAt: "2026-12-31T06:15:00", copies: 2, failed: false, after: null },
    ...overrides,
  } as unknown as AdminStatus;
  vi.spyOn(adminApi, "status").mockResolvedValue(status);
  vi.spyOn(adminApi, "backups").mockResolvedValue(list);
  vi.spyOn(adminApi, "storage").mockResolvedValue({ contentBytes: 1, databaseBytes: 1, indexBytes: 1, freeBytes: 4e11 });
  const client = new QueryClient();
  render(<MantineProvider><ModalsProvider><QueryClientProvider client={client}><ReauthProvider><LibraryPage onRestart={vi.fn()} /></ReauthProvider></QueryClientProvider></ModalsProvider></MantineProvider>);
  return { client };
}

it("保存先を断られたら、窓を閉じずに理由を言う", async () => {
  const message = "このフォルダーには書き込めません";
  const set = vi.spyOn(adminApi, "setBackupFolder").mockRejectedValue(new ApiFailure(400, "invalid_request", message));
  show();
  const user = userEvent.setup();
  const change = await screen.findByRole("button", { name: "変更" });
  await waitFor(() => expect(change).toBeEnabled());
  await user.click(change);
  const folder = await screen.findByRole("textbox", { name: "サーバーのPCのフォルダー" });
  await user.clear(folder);
  await user.type(folder, "E:\\backup");
  await user.click(screen.getByRole("button", { name: "保存先を変更" }));
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(set).toHaveBeenCalledExactlyOnceWith("E:\\backup");
});

it("バックアップは、確かめてから一つだけ削除する", async () => {
  const remove = vi.spyOn(adminApi, "removeBackup").mockResolvedValue(undefined);
  show();
  const user = userEvent.setup();
  const menus = await screen.findAllByRole("button", { name: /のバックアップの操作$/ });
  await user.click(menus[1]!);
  await user.click(await screen.findByRole("menuitem", { name: "削除" }));
  expect(remove).not.toHaveBeenCalled();
  await user.click(await screen.findByRole("button", { name: "バックアップを削除" }));
  await waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith("2026-12-30-061500"));
});

it("受け取った内容が再起動を待っているときは、再起動を先に出す", async () => {
  show({ shipment: { state: "ready", shipmentId: "a", generation: null, works: 20, restarting: false, error: null } });
  expect(await screen.findByRole("button", { name: "再起動" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "今すぐバックアップ" })).toBeNull();
});

const backup = { enabled: true, time: "06:15", keep: 7, weekly: 4, running: false, lastAt: "2026-12-31T06:15:00", copies: 2, failed: false, after: null };

it("時刻と残す数をまとめて保存し、読み直しで書きかけを消さない", async () => {
  const set = vi.spyOn(adminApi, "setBackupSettings").mockResolvedValue(undefined);
  const { client } = show();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "時刻と残す数" }));
  const save = await screen.findByRole("button", { name: "保存" });
  expect(save).toBeDisabled();
  const keep = screen.getByRole("textbox", { name: "日ごとに残す数" });
  await user.clear(keep);
  expect(save).toBeDisabled();
  await user.type(keep, "14");
  act(() => { client.setQueryData<AdminStatus>(["status"], (current) => ({ ...current!, backup: { ...backup, running: true, weekly: 5 } })); });
  expect(keep).toHaveValue("14日分");
  await user.click(save);
  await waitFor(() => expect(set).toHaveBeenCalledExactlyOnceWith({ enabled: true, time: "06:15", keep: 14, weekly: 4 }));
});

it("オフにするときは、時刻と残す数をそのまま覚えておく", async () => {
  const set = vi.spyOn(adminApi, "setBackupSettings").mockResolvedValue(undefined);
  show();
  await userEvent.click(await screen.findByRole("switch", { name: "毎日バックアップする" }));
  await waitFor(() => expect(set).toHaveBeenCalledExactlyOnceWith({ enabled: false, time: "06:15", keep: 7, weekly: 4 }));
});

it("前回の失敗を出し、もう一度作るよう頼める", async () => {
  const run = vi.spyOn(adminApi, "backUp").mockResolvedValue(undefined);
  show({ backup: { ...backup, enabled: false, failed: true } });
  expect(await screen.findByText(/前回は作れませんでした/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "今すぐバックアップ" }));
  await waitFor(() => expect(run).toHaveBeenCalledOnce());
});

it("作っている間は中止でき、止まるまで押し直せない", async () => {
  const cancel = vi.spyOn(adminApi, "cancelBackUp").mockResolvedValue(undefined);
  const { client } = show({ backup: { ...backup, running: true } });
  const stop = await screen.findByRole("button", { name: "バックアップを中止" });
  expect(screen.queryByRole("button", { name: "今すぐバックアップ" })).toBeNull();
  await userEvent.click(stop);
  await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  const update = (next: Partial<typeof backup> & { stopping?: boolean; stoppedAt?: string }) => act(() => { client.setQueryData<AdminStatus>(["status"], (current) => ({ ...current!, backup: { ...backup, ...next } })); });
  update({ running: true, stopping: true });
  expect(await screen.findByText("中止しています")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "バックアップを中止" })).toBeDisabled();
  update({ stoppedAt: "2027-01-01T06:15:00" });
  expect(await screen.findByText("前回のバックアップは中止しました")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "今すぐバックアップ" })).toBeEnabled();
});

it("保存先が開けなくても、別の場所へ変えられる", async () => {
  show();
  vi.spyOn(adminApi, "backups").mockResolvedValue({ folder: "E:\\backup", defaultFolder: false, sameDrive: false, unreachable: true, freeBytes: null, copies: [] });
  expect(await screen.findByText(/開けません。/)).toBeInTheDocument();
  expect(screen.queryByText("まだありません。")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "変更" })).toBeEnabled();
});
