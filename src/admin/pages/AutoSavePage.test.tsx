import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ServerUpdates } from "@/lib/serverUpdates";
import { adminApi, type AdminStatus } from "../api";
import { AutoSavePage } from "./AutoSavePage";

afterEach(() => vi.restoreAllMocks());

const source = (name: "pixiv" | "fanbox", connected: boolean) => ({ source: name, connected, expired: false, newWorksHours: 24, revisionDays: 7, dailySaves: 300, savedToday: 0, nextNewWorks: null, nextRevisions: null, lastNewWorks: null, lastRevisions: null });

function show(overrides: Partial<ServerUpdates>) {
  const updates: ServerUpdates = { available: true, enabled: true, time: "00:00", checking: false, sources: [source("pixiv", true), source("fanbox", false)], ...overrides };
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(["status"], { version: "0.50.0", updates } as unknown as AdminStatus);
  client.setQueryData(["checks"], []);
  vi.spyOn(adminApi, "status").mockResolvedValue({ version: "0.50.0", updates } as unknown as AdminStatus);
  vi.spyOn(adminApi, "checks").mockResolvedValue([]);
  render(<MantineProvider><QueryClientProvider client={client}><AutoSavePage /></QueryClientProvider></MantineProvider>);
}

it("確認していない間は今すぐ実行でき、確認中は中止できる", async () => {
  const run = vi.spyOn(adminApi, "runUpdates").mockResolvedValue(undefined);
  show({});
  await userEvent.click(screen.getByRole("button", { name: "今すぐ実行" }));
  expect(run).toHaveBeenCalledExactlyOnceWith(null);
  expect(screen.queryByRole("button", { name: "中止" })).toBeNull();
});

it("確認中は中止を頼む", async () => {
  const cancel = vi.spyOn(adminApi, "cancelUpdates").mockResolvedValue(undefined);
  show({ checking: true });
  expect(screen.queryByRole("button", { name: "今すぐ実行" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "中止" }));
  await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
});

it("オフにしても、間隔と上限は変えずに送る", async () => {
  const set = vi.spyOn(adminApi, "setUpdates").mockResolvedValue(undefined);
  show({});
  await userEvent.click(screen.getByRole("switch", { name: "自動保存" }));
  expect(set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ enabled: false, time: "00:00", pixiv: { newWorksHours: 24, revisionDays: 7, dailySaves: 300 } }));
});

it("使える接続が無ければ、実行できず渡し方を言う", () => {
  show({ sources: [source("pixiv", false), source("fanbox", false)] });
  expect(screen.getByRole("button", { name: "今すぐ実行" })).toBeDisabled();
  expect(screen.getByText("取得元の接続がありません")).toBeInTheDocument();
});
