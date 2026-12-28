import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ServerBackup } from "@/lib/serverBackup";
import { BackupCard } from "./BackupCard";

afterEach(() => vi.unstubAllGlobals());

const backup: ServerBackup = { enabled: true, time: "06:15", keep: 7, weekly: 4, running: false, lastAt: null, copies: 0, failed: false, after: null };

function show(value: ServerBackup) {
  const sent: Array<[string, unknown]> = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    sent.push([`${init.method} ${path}`, init.body ? JSON.parse(String(init.body)) : undefined]);
    return new Response(null, { status: 204 });
  }));
  const page = (next: ServerBackup) => (
    <MantineProvider>
      <QueryClientProvider client={client}><BackupCard backup={next} /></QueryClientProvider>
    </MantineProvider>
  );
  const client = new QueryClient();
  const { rerender } = render(page(value));
  return { sent, update: (next: ServerBackup) => rerender(page(next)) };
}

it("時刻と残す数をまとめて保存し、読み直しで書きかけを消さない", async () => {
  const { sent, update } = show(backup);
  const user = userEvent.setup();
  const save = screen.getByRole("button", { name: "保存" });
  expect(save).toBeDisabled();
  const keep = screen.getByRole("textbox", { name: "日ごとに残す数" });
  await user.clear(keep);
  expect(save).toBeDisabled();
  await user.type(keep, "14");
  update({ ...backup, running: true });
  expect(keep).toHaveValue("14 日分");
  await user.click(save);
  await waitFor(() => expect(sent).toEqual([["PUT /api/admin/settings/backup", { enabled: true, time: "06:15", keep: 14, weekly: 4 }]]));
});

it("切るときは、時刻と残す数をそのまま覚えておく", async () => {
  const { sent } = show(backup);
  await userEvent.setup().click(screen.getByRole("switch", { name: "毎日バックアップする" }));
  await waitFor(() => expect(sent).toEqual([["PUT /api/admin/settings/backup", { enabled: false, time: "06:15", keep: 7, weekly: 4 }]]));
});

it("前回の失敗を出し、もう一度作るよう頼める", async () => {
  const { sent } = show({ ...backup, enabled: false, failed: true });
  expect(screen.getByText("毎日は作りません。押したときだけ作ります。")).toBeInTheDocument();
  expect(screen.getByText(/前回は作れませんでした/)).toBeInTheDocument();
  await userEvent.setup().click(screen.getByRole("button", { name: "今すぐバックアップ" }));
  await waitFor(() => expect(sent).toEqual([["POST /api/admin/backup", undefined]]));
});
