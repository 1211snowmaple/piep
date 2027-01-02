import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ConnectionState } from "../api";
import { ReauthProvider } from "../shared";
import { SettingsPage } from "./SettingsPage";

afterEach(() => vi.unstubAllGlobals());

it("既定の管理画面アドレスが変わったら、ほかの入力を保ったまま新しい既定値を表示する", async () => {
  const connection: ConnectionState = {
    running: { listen: "127.0.0.1:38777", adminListen: null, publicUrl: null, localAdmin: null, tls: "none" },
    saved: null,
    localAdminAddress: "127.0.0.1:38778",
    restartable: false,
    problem: null,
  };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    expect(path).toBe("/api/admin/status");
    return Response.json({ serverName: "試験用" });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(["connection"], connection);
  client.setQueryData(["notify"], []);
  render(
    <MantineProvider>
      <QueryClientProvider client={client}>
        <ReauthProvider><SettingsPage go={vi.fn()} onDisabled={vi.fn()} unsaved={{ current: null }} unsavedName={{ current: null }} onRestart={vi.fn()} /></ReauthProvider>
      </QueryClientProvider>
    </MantineProvider>,
  );

  const user = userEvent.setup();
  const publicUrl = screen.getByRole("textbox", { name: "公開URL" });
  const split = screen.getByRole("switch", { name: "管理画面のアドレスを分ける" });
  await user.type(publicUrl, "https://example.test/");
  client.setQueryData(["connection"], { ...connection, localAdminAddress: "127.0.0.1:40000" });
  await waitFor(() => expect(split).toHaveAccessibleDescription(/127\.0\.0\.1:40000/));
  await user.click(split);

  expect(screen.getByRole("textbox", { name: "管理画面用のアドレス" })).toHaveValue("127.0.0.1:40000");
  expect(publicUrl).toHaveValue("https://example.test/");
});
