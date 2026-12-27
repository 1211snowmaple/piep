import { MantineProvider } from "@mantine/core";
import { Notifications, notifications } from "@mantine/notifications";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useServerNotices } from "./useServerNotices";

const api = vi.hoisted(() => ({ handlers: {} as Record<string, (event: { payload: unknown }) => void>, find: vi.fn() }));
vi.mock("@/services/dbApi", () => ({ isTauriRuntime: () => true }));
vi.mock("@/services/shelfApi", () => ({ shelfFindWork: api.find }));
vi.mock("@/services/eventBus", () => ({
  subscribeTauriEvent: (event: string, handler: (event: { payload: unknown }) => void) => {
    api.handlers[event] = handler;
    return () => { delete api.handlers[event]; };
  },
}));

const target = (page: string, sourceId: string | null = null) => ({ page, source: sourceId && "pixiv", sourceId });
const navigate = vi.fn();
const Page = () => { useServerNotices(navigate); return null; };

beforeEach(() => {
  vi.resetAllMocks();
  api.find.mockResolvedValue(null);
  render(<MantineProvider env="test"><Notifications /><Page /></MantineProvider>);
});
afterEach(() => { act(() => notifications.clean()); cleanup(); });

it("OS の通知を押したら、関係する画面を開く", async () => {
  const open = async (value: object) => {
    navigate.mockReset();
    api.handlers["server-notice-opened"]({ payload: value });
    await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
    return navigate.mock.calls[0][0];
  };
  expect(await open(target("server"))).toBe("/settings?section=server");
  expect(await open(target("updates"))).toBe("/settings?section=server");
  expect(await open(target("library"))).toBe("/library");
  // まだ手元に届いていない作品なら、ライブラリを開く。
  expect(await open(target("work", "42"))).toBe("/library");
  api.find.mockResolvedValue({ id: "w", title: "題" });
  expect(await open(target("work", "42"))).toBe("/works/w");
  expect(api.find).toHaveBeenLastCalledWith("pixiv", "42");
  api.find.mockRejectedValue(new Error("読めない"));
  expect(await open(target("work", "42"))).toBe("/library");
});

it("窓を見ている間は画面の中に出し、押すと開く", async () => {
  act(() => api.handlers["server-notices"]({ payload: [{ title: "バックアップに失敗しました", text: "理由", target: target("server") }] }));
  fireEvent.click(await screen.findByText("バックアップに失敗しました"));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("/settings?section=server"));
});
