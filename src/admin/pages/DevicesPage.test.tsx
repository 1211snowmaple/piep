import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ReauthProvider } from "../shared";
import { DevicesPage } from "./DevicesPage";

afterEach(() => vi.unstubAllGlobals());

function renderDevices() {
  render(
    <MantineProvider>
      <ModalsProvider>
        <QueryClientProvider client={new QueryClient()}>
          <ReauthProvider>
            <DevicesPage />
          </ReauthProvider>
        </QueryClientProvider>
      </ModalsProvider>
    </MantineProvider>,
  );
}

it("管理者の入れ替えを断られた理由を端末ページに表示する", async () => {
  const message = "このアドレスはこの PC でしか使えません。登録する端末から届く URL を使ってください";
  const fetch = vi.fn(async (path: string) => {
    if (path === "/api/admin/status") {
      return Response.json({
        devices: [{ id: "admin", name: "試験端末", role: "admin", createdAt: "2026-01-01T00:00:00Z" }],
      });
    }
    expect(path).toBe("/api/admin/pairings");
    return Response.json({ code: "invalid_request", message }, { status: 400 });
  });
  vi.stubGlobal("fetch", fetch);
  renderDevices();

  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "別のPCに切り替える" }));
  await user.click(await screen.findByRole("button", { name: "登録文字列を表示" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  expect(screen.queryByRole("button", { name: "登録文字列をコピー" })).toBeNull();
});

const createdAt = "2026-01-01T00:00:00Z";
type Row = { id: string; name: string; role: string; createdAt: string; readsShelf?: boolean; requestsSaves?: boolean };

/** 変えた結果を次の状態に映す、小さなサーバー。 */
function serve(devices: Row[]) {
  const sent: [string, string, unknown][] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/admin/status") return Response.json({ devices });
    if (path === "/api/admin/pairings") return Response.json({ payload: "piep:test", expiresInSeconds: 300 });
    const body = JSON.parse(String(init?.body)) as { read?: boolean; allow?: boolean; name?: string };
    sent.push([init?.method ?? "GET", path, body]);
    const device = devices.find((row) => path.startsWith(`/api/admin/devices/${row.id}`))!;
    if (path.endsWith("/shelf")) Object.assign(device, { readsShelf: body.read, ...(body.read ? {} : { requestsSaves: false }) });
    else if (path.endsWith("/saves")) device.requestsSaves = body.allow;
    else device.name = body.name!;
    return new Response(null, { status: 204 });
  }));
  return { devices, sent };
}

it("携帯ごとに閲覧と保存の許可を変え、閲覧を外すと保存も外れる", async () => {
  const { sent } = serve([
    { id: "admin", name: "試験 PC", role: "admin", createdAt, readsShelf: false },
    { id: "first", name: "一台目", role: "reader", createdAt, readsShelf: false },
  ]);
  renderDevices();
  const user = userEvent.setup();
  const read = () => screen.getByRole("switch", { name: "一台目の閲覧を許可" });
  const save = () => screen.getByRole("switch", { name: "一台目の保存を許可" });

  await screen.findByRole("row", { name: /一台目/ });
  // 読めない携帯には、保存だけを許可できない。
  expect(save()).toBeDisabled();
  await user.click(read());
  await waitFor(() => expect(save()).toBeEnabled());
  await user.click(save());
  await waitFor(() => expect(save()).toBeChecked());
  await user.click(read());
  await waitFor(() => expect(read()).not.toBeChecked());
  expect(save()).not.toBeChecked();
  expect(sent).toEqual([
    ["PUT", "/api/admin/devices/first/shelf", { read: true }],
    ["PUT", "/api/admin/devices/first/saves", { allow: true }],
    ["PUT", "/api/admin/devices/first/shelf", { read: false }],
  ]);
  expect(within(screen.getByRole("row", { name: /試験 PC/ })).queryByRole("switch")).toBeNull();
});

it("携帯の名前を変える", async () => {
  const { sent } = serve([{ id: "first", name: "同じ機種", role: "reader", createdAt, readsShelf: true }]);
  renderDevices();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "同じ機種の操作" }));
  await user.click(await screen.findByRole("menuitem", { name: "名前を変更" }));
  const name = await screen.findByRole("textbox", { name: "名前" });
  expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
  await user.clear(name);
  await user.type(name, " 寝室の携帯 {Enter}");
  await screen.findByRole("row", { name: /寝室の携帯/ });
  expect(sent).toEqual([["PUT", "/api/admin/devices/first", { name: "寝室の携帯" }]]);
});

it("登録できたら、閲覧と保存の許可をその場で決められる", async () => {
  const { devices } = serve([{ id: "old", name: "前からある携帯", role: "reader", createdAt, readsShelf: true }]);
  renderDevices();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "携帯を追加" }));
  const dialog = await screen.findByRole("dialog", { name: "携帯を追加" });
  await within(dialog).findByRole("button", { name: "登録文字列をコピー" });
  devices.push({ id: "new", name: "新しい携帯", role: "reader", createdAt, readsShelf: false });
  await user.click(await within(dialog).findByRole("switch", { name: "新しい携帯の閲覧を許可" }, { timeout: 8_000 }));
  await waitFor(() => expect(within(dialog).getByRole("switch", { name: "新しい携帯の閲覧を許可" })).toBeChecked());
  await user.click(within(dialog).getByRole("button", { name: "完了" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}, 15_000);

it("本棚を配っていないときも携帯で読めないことが分かる", async () => {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    expect(path).toBe("/api/admin/status");
    return Response.json({
      devices: [{ id: "reader", name: "試験携帯", role: "reader", createdAt: "2026-01-01T00:00:00Z" }],
    });
  }));
  renderDevices();

  const reader = await screen.findByRole("row", { name: /試験携帯/ });
  expect(within(reader).getAllByText("配信なし")[0]).toBeInTheDocument();
});
