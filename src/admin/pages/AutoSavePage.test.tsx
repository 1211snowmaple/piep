import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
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
  vi.spyOn(adminApi, "watches").mockResolvedValue([]);
  if (!vi.isMockFunction(adminApi.saves)) vi.spyOn(adminApi, "saves").mockResolvedValue([]);
  render(<MantineProvider><QueryClientProvider client={client}><ModalsProvider><AutoSavePage go={() => undefined} /></ModalsProvider></QueryClientProvider></MantineProvider>);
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

it("保存している間も次の欄へ移れ、続けて変えた分は前の変更に重ねて順に送る", async () => {
  let finish = () => {};
  const set = vi.spyOn(adminApi, "setUpdates").mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue(undefined);
  show({});
  const first = screen.getByLabelText("pixivの1日の保存上限");
  await userEvent.clear(first);
  await userEvent.type(first, "500{Enter}");
  await userEvent.tab();
  const second = screen.getByLabelText("FANBOXの1日の保存上限");
  expect(second).toHaveFocus();
  expect(set).toHaveBeenCalledOnce();
  await userEvent.clear(second);
  await userEvent.type(second, "40{Enter}");
  expect(set).toHaveBeenCalledOnce();
  finish();
  await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
  expect(set.mock.lastCall?.[0]).toMatchObject({ enabled: true, pixiv: { dailySaves: 500 }, fanbox: { dailySaves: 40 } });
});

it("取得元ごとに実行でき、接続は確かめてから削除する", async () => {
  const run = vi.spyOn(adminApi, "runUpdates").mockResolvedValue(undefined);
  const remove = vi.spyOn(adminApi, "removeCredentials").mockResolvedValue(undefined);
  show({});
  await userEvent.click(screen.getByRole("button", { name: "pixiv の新作を今すぐ確認して保存" }));
  expect(run).toHaveBeenCalledExactlyOnceWith("pixiv");
  await userEvent.click(await screen.findByRole("button", { name: "pixiv の接続の操作" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "接続を削除" }));
  expect(remove).not.toHaveBeenCalled();
  await userEvent.click(await screen.findByRole("button", { name: "接続を削除" }));
  await waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith("pixiv"));
});

it("接続が無い取得元と期限の切れた取得元には、渡すボタンを出さず、渡せる場所を言う", () => {
  const soon = Date.now() + 3_600_000;
  show({ sources: [{ ...source("pixiv", true), expired: true, nextNewWorks: soon, nextRevisions: soon }, source("fanbox", false)] });
  expect(screen.queryByText(/次回/)).toBeNull();
  expect(screen.getByText(/接続がありません。デスクトップ版の/)).toBeInTheDocument();
  expect(screen.getByText(/接続の期限が切れています。デスクトップ版で/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /渡/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "FANBOX の接続の操作" })).toBeNull();
});

it("携帯から頼まれた保存は、失敗を再試行でき、待っている分を中止できる", async () => {
  const save = (requestId: string, overrides: object) => ({ requestId, device: "phone", deviceName: "通勤用の携帯", source: "pixiv", sourceId: "42", status: "saved", reason: null, title: requestId, createdAt: 1, updatedAt: 1, ...overrides });
  vi.spyOn(adminApi, "saves").mockResolvedValue([
    save("待つ作品", { status: "accepted" }),
    save("落ちた作品", { status: "attention", reason: "source_busy" }),
    save("切れた作品", { source: "fanbox", status: "attention", reason: "auth_required" }),
    save("済んだ作品", {}),
  ]);
  const retry = vi.spyOn(adminApi, "retrySave").mockResolvedValue(undefined);
  const withdraw = vi.spyOn(adminApi, "withdrawSave").mockResolvedValue(undefined);
  show({});
  await userEvent.click(await screen.findByRole("button", { name: "落ちた作品を再試行" }));
  await waitFor(() => expect(retry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ device: "phone", requestId: "落ちた作品" })));
  await waitFor(() => expect(screen.getByRole("button", { name: "待つ作品の保存を中止" })).toBeEnabled());
  await userEvent.click(screen.getByRole("button", { name: "待つ作品の保存を中止" }));
  await waitFor(() => expect(withdraw).toHaveBeenCalledOnce());
  // 接続の無い取得元は、再試行しても同じ結果になる。
  expect(screen.queryByRole("button", { name: "切れた作品を再試行" })).toBeNull();
  expect(screen.getAllByText("FANBOXの接続が切れています").length).toBeGreaterThan(0);
});
