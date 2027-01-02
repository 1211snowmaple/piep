import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { adminApi, type NotifyTarget } from "../api";
import { ReauthProvider } from "../shared";
import { NotifyRows } from "./NotifyRows";

afterEach(() => vi.restoreAllMocks());

const target: NotifyTarget = { id: "n1", kind: "ntfy", host: "notify.example.net", events: null, heartbeatMinutes: null, failed: false };

function show(targets: NotifyTarget[]) {
  vi.spyOn(adminApi, "notify").mockResolvedValue(targets);
  render(<MantineProvider><QueryClientProvider client={new QueryClient()}><ModalsProvider><ReauthProvider><NotifyRows /></ReauthProvider></ModalsProvider></QueryClientProvider></MantineProvider>);
}

it("送り先を、知らせる出来事を選んで追加する", async () => {
  const add = vi.spyOn(adminApi, "addNotify").mockResolvedValue(undefined);
  show([]);
  await userEvent.click(await screen.findByRole("button", { name: "送り先を追加" }));
  const dialog = await screen.findByRole("dialog", { name: "通知の送り先を追加" });
  const submit = within(dialog).getByRole("button", { name: "追加" });
  expect(submit).toBeDisabled();
  await userEvent.type(within(dialog).getByRole("textbox", { name: "URL" }), "https://notify.example.net/topic");
  await userEvent.click(within(dialog).getByRole("radio", { name: "出来事を選ぶ" }));
  await userEvent.click(within(dialog).getByRole("checkbox", { name: "サーバーの起動" }));
  await userEvent.click(submit);
  await waitFor(() => expect(add).toHaveBeenCalledOnce());
  const sent = add.mock.calls[0][0];
  expect(sent).toMatchObject({ kind: "ntfy", url: "https://notify.example.net/topic", heartbeatMinutes: null });
  // 選び始めは、選ばないときと同じ問題の一式から。
  expect(sent.events).toEqual(expect.arrayContaining(["backup_failed", "server_down", "server_started"]));
  expect(sent.events).not.toContain("backup_finished");
});

it("URLを入れずに変えると、今のURLを使い続ける", async () => {
  const change = vi.spyOn(adminApi, "changeNotify").mockResolvedValue(undefined);
  show([{ ...target, kind: "uptime-kuma", heartbeatMinutes: 5 }]);
  await userEvent.click(await screen.findByRole("button", { name: "notify.example.netの操作" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "変更" }));
  const dialog = await screen.findByRole("dialog");
  const minutes = within(dialog).getByRole("textbox", { name: "動いていることを伝える間隔" });
  await userEvent.clear(minutes);
  await userEvent.type(minutes, "10");
  await userEvent.click(within(dialog).getByRole("button", { name: "保存" }));
  await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith("n1", { kind: "uptime-kuma", url: null, events: null, heartbeatMinutes: 10 }));
});

it("試し送信が届かなければ、理由を見せて一覧を読み直す", async () => {
  const test = vi.spyOn(adminApi, "testNotify").mockRejectedValue(new Error("届きません"));
  show([{ ...target, failed: true }]);
  expect(await screen.findByText("最後の通知を送れませんでした")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "notify.example.netに試し送信" }));
  expect(test).toHaveBeenCalledExactlyOnceWith("n1");
  await waitFor(() => expect(adminApi.notify).toHaveBeenCalledTimes(2));
});
