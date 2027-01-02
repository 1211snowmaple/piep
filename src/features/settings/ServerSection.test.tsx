import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { theme } from "@/theme";
import type { DesktopServerStatus, RemoteServerStatus } from "@/services/serverApi";

const api = vi.hoisted(() => ({
  serverStatus: vi.fn(),
  serverCreateReaderPairing: vi.fn(),
  serverRemoteDevices: vi.fn(),
  serverRemoteStatus: vi.fn(),
  serverUpdateRemote: vi.fn(),
  serverCheckRemoteUpdate: vi.fn(),
  serverAdminLink: vi.fn(),
  serverConnectRemote: vi.fn(),
  serverDisconnectRemote: vi.fn(),
  serverSetAutoSend: vi.fn(),
  serverSetNotices: vi.fn(),
  serverSendNow: vi.fn(),
  serverSendStop: vi.fn(),
  serverSetRemoteSaveRequests: vi.fn(),
  serverSetRemoteShelfReader: vi.fn(),
  serverSetRemoteCredentials: vi.fn(),
  serverSetRemoteUpdates: vi.fn(),
  serverRunRemoteUpdates: vi.fn(),
  serverBackUpRemote: vi.fn(),
}));
vi.mock("@/services/serverApi", () => api);
const opener = vi.hoisted(() => ({ openExternalUrl: vi.fn() }));
vi.mock("@/services/openerApi", () => opener);

import { nextAction, remoteView, ServerSection, stageRemaining } from "@/features/settings/ServerSection";

function status(overrides: Partial<DesktopServerStatus> = {}): DesktopServerStatus {
  return {
    remote: null,
    connectionIssue: null,
    autoSend: false,
    hasUnsentChanges: false,
    autoSendWait: null,
    send: { running: false, phase: "", phaseStartedAt: null, filesTotal: 0, filesDone: 0, bytesTotal: 0, bytesDone: 0, message: null },
    lastSend: { finishedAt: null, publishedAt: null, works: null, filesAdded: null, error: null },
    lastReceived: { at: null, saved: 0, conflicts: 0, error: null },
    notices: false,
    ...overrides,
  };
}

const phone = { id: "b", name: "Pixel", role: "reader" as const, createdAt: "2026-11-01T00:00:00Z", lastSeenAt: null };
const admin = { id: "a", name: "PC", role: "admin" as const, createdAt: "2026-11-01T00:00:00Z", lastSeenAt: null };

function remote(overrides: Partial<RemoteServerStatus> = {}): RemoteServerStatus {
  return {
    version: "0.36.0",
    apiVersion: 2,
    shelf: { libraryId: "0190", syncEpoch: "0191", works: "12" },
    publicUrl: null,
    update: { auto: true, window: "03:00-06:00", phase: { state: "idle" }, latest: "0.36.0", lastCheckedAt: "2026-11-01T00:00:00Z", lastError: null, lastAppliedAt: null, skipped: [] },
    serverName: "Maple",
    adminWeb: "available",
    devices: [admin, phone],
    ...overrides,
  };
}

const connected = () => status({ remote: { url: "https://server.example/", fingerprint: null } });

function renderSection(runtime = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MantineProvider theme={theme}>
      <ModalsProvider>
        <QueryClientProvider client={client}>
          <ServerSection runtime={runtime} />
        </QueryClientProvider>
      </ModalsProvider>
    </MantineProvider>,
  );
}

describe("ServerSection", () => {
  beforeEach(() => {
    for (const mock of Object.values(api)) mock.mockReset();
    api.serverRemoteDevices.mockResolvedValue([]);
    api.serverRemoteStatus.mockResolvedValue({ version: "0.31.0", apiVersion: 2, shelf: { libraryId: "0190", syncEpoch: "0191", works: "12" }, publicUrl: null, update: null });
  });

  it("reads the disconnected status and disables registration in the preview", async () => {
    api.serverStatus.mockResolvedValue(status());
    renderSection(false);
    expect(screen.getByText("サーバーの操作はデスクトップアプリで利用できます")).toBeTruthy();
    expect(await screen.findByLabelText("管理者用の登録文字列")).toBeDisabled();
    expect(screen.getByRole("button", { name: /^接続$/ })).toBeDisabled();
    expect(api.serverStatus).toHaveBeenCalledOnce();
    expect(api.serverConnectRemote).not.toHaveBeenCalled();
  });

  it("asks for registration again when the saved connection could not be read", async () => {
    api.serverStatus.mockResolvedValue(status({ connectionIssue: "settingsUnreadable" }));
    renderSection();
    expect(await screen.findByText("保存した接続設定を読み込めませんでした。サーバーを登録し直してください。")).toBeTruthy();
    expect(screen.getByLabelText("管理者用の登録文字列")).toBeTruthy();
  });

  it("connects to a standalone server with the pasted string and clears it", async () => {
    api.serverStatus.mockResolvedValue(status());
    api.serverConnectRemote.mockResolvedValue(status());
    renderSection();
    const input = await screen.findByLabelText("管理者用の登録文字列");
    expect(screen.queryByText("保存した接続設定を読み込めませんでした。サーバーを登録し直してください。")).toBeNull();
    fireEvent.change(input, { target: { value: "  {\"version\":2}  " } });
    fireEvent.click(screen.getByRole("button", { name: "接続" }));
    await waitFor(() => expect(api.serverConnectRemote).toHaveBeenCalledWith("  {\"version\":2}  "));
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(""));
  });

  it("サーバーの知らせは既定で切ってあり、押すと入る", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote());
    api.serverSetNotices.mockResolvedValue({ ...connected(), notices: true });
    renderSection();
    const toggle = await screen.findByRole<HTMLInputElement>("switch", { name: /サーバーの知らせを受け取る/ });
    expect(toggle.checked).toBe(false);
    api.serverStatus.mockResolvedValue({ ...connected(), notices: true });
    fireEvent.click(toggle);
    await waitFor(() => expect(api.serverSetNotices).toHaveBeenCalledWith(true));
    await waitFor(() => expect(toggle.checked).toBe(true));
  });

  it("shows sending progress and lets it be stopped", async () => {
    api.serverStatus.mockResolvedValue(status({
      remote: { url: "https://server.example/", fingerprint: null },
      send: { running: true, phase: "upload", phaseStartedAt: null, filesTotal: 10, filesDone: 4, bytesTotal: 100, bytesDone: 50, message: null },
    }));
    api.serverRemoteStatus.mockResolvedValue(remote());
    api.serverSendStop.mockResolvedValue(status());
    renderSection();
    expect(await screen.findByText("送っています 50%")).toBeTruthy();
    expect(screen.getByText("4 / 10 部分")).toBeInTheDocument();
    expect(await screen.findByText("12作品")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "中止" }));
    await waitFor(() => expect(api.serverSendStop).toHaveBeenCalled());
  });

  it("未反映の変更があるときは送信開始の目安と前回の反映を出す", async () => {
    api.serverStatus.mockResolvedValue({
      ...connected(),
      autoSend: true,
      hasUnsentChanges: true,
      autoSendWait: { seconds: 150, retry: false },
      lastSend: { finishedAt: "2026-11-02T00:00:00Z", publishedAt: "2026-11-01T00:00:00Z", works: null, filesAdded: null, error: "最後の送信に失敗しました" },
    });
    api.serverRemoteStatus.mockResolvedValue(remote());
    renderSection();
    expect(await screen.findByText("自動の同期まで あと約3分")).toBeInTheDocument();
    expect(screen.getByText(/^前回 /)).toBeInTheDocument();
    expect(screen.getByText("最後の送信に失敗しました")).toBeInTheDocument();
  });

  it("サーバーで保存した作品を受け取れない理由と、この PC の版を残した件数を出す", async () => {
    api.serverStatus.mockResolvedValue({
      ...connected(),
      lastReceived: { at: "2026-12-01T00:00:00Z", saved: 0, conflicts: 2, error: "サーバーの応答を読み取れません" },
    });
    api.serverRemoteStatus.mockResolvedValue(remote());
    renderSection();
    expect(await screen.findByText("サーバーで保存した作品を受け取れませんでした: サーバーの応答を読み取れません")).toBeInTheDocument();
    expect(screen.getByText(/2件は、この PC でも別の版を保存していたので/)).toBeInTheDocument();
  });

  it("差分の照合と転送を別の進み具合として扱う", async () => {
    api.serverStatus.mockResolvedValue({
      ...connected(),
      send: { running: true, phase: "manifest", phaseStartedAt: new Date(Date.now() - 100_000).toISOString(), filesTotal: 200, filesDone: 80, bytesTotal: 0, bytesDone: 0, message: null },
    });
    api.serverRemoteStatus.mockResolvedValue(remote());
    renderSection();
    expect(await screen.findByText("サーバーにある部分と照合しています")).toBeInTheDocument();
    expect(screen.getByText("照合済み 80 / 200 部分")).toBeInTheDocument();
    expect(screen.getByText("（段階 2 / 4・この段階はあと約3分）")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "差分の照合の進み具合" })).toHaveAttribute("aria-valuenow", "40");
  });

  it("数えられない段では段の番号だけを出し、公開が最後になることを伝える", async () => {
    api.serverStatus.mockResolvedValue({
      ...connected(),
      send: { running: true, phase: "assemble", phaseStartedAt: new Date(Date.now() - 120_000).toISOString(), filesTotal: 10, filesDone: 10, bytesTotal: 100, bytesDone: 100, message: null },
    });
    api.serverRemoteStatus.mockResolvedValue(remote());
    renderSection();
    expect(await screen.findByText("（段階 4 / 4）")).toBeInTheDocument();
    expect(screen.getByText("終わるまで、携帯には前の内容が出ます")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("残り時間は、進んだ量が分かってから出す", () => {
    const now = Date.parse("2026-12-01T00:10:00Z");
    const ago = (seconds: number) => new Date(now - seconds * 1_000).toISOString();
    expect(stageRemaining(null, 5, 10, now)).toBeNull();
    expect(stageRemaining(ago(60), 0, 10, now)).toBeNull();
    expect(stageRemaining(ago(5), 5, 10, now)).toBeNull();
    expect(stageRemaining(ago(-60), 5, 10, now)).toBeNull();
    expect(stageRemaining(ago(60), 5, 10, now)).toBe("この段階はあと1分以内の見込み");
    expect(stageRemaining(ago(60), 1, 10, now)).toBe("この段階はあと約9分");
  });

  it("棚が読めるようになったあとも検索が準備中なら知らせる", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote({
      shelf: { libraryId: "0190", syncEpoch: "0191", works: "12", searchReady: false },
    }));
    renderSection();
    expect(await screen.findByText("ライブラリは読めます。検索の準備はまだ完了していません")).toBeInTheDocument();
  });

  it("keeps disconnecting and revoking out of the everyday screen", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote());
    renderSection();
    expect(await screen.findByText("Maple に接続しています")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /解除/ })).toBeNull();
    expect(screen.getByRole("button", { name: "アドレスをコピー" })).toBeTruthy();
  });

  it("opens the admin screen with a one-time link", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote());
    api.serverAdminLink.mockResolvedValue("https://server.example/admin/#ticket=abc");
    renderSection();
    const open = await screen.findByRole("button", { name: "管理画面を開く" });
    await waitFor(() => expect((open as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(open);
    await waitFor(() => expect(opener.openExternalUrl).toHaveBeenCalledWith("https://server.example/admin/#ticket=abc"));
  });

  it("lets each phone read the new shelf only when the server serves one, and says when a restart is due", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote());
    renderSection();
    await screen.findByRole("button", { name: "管理画面を開く" });
    expect(screen.queryByRole("checkbox", { name: "Pixelの閲覧" })).toBeNull();

    expect(screen.queryByText("サーバーを再起動すると、新しいライブラリを読めます")).toBeNull();

    api.serverRemoteStatus.mockResolvedValue(remote({ devices: [admin, { ...phone, readsShelf: false }], shelfPending: true }));
    api.serverSetRemoteShelfReader.mockResolvedValue(undefined);
    cleanup();
    renderSection();
    const toggle = await screen.findByRole("checkbox", { name: "Pixelの閲覧" });
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    expect((toggle as HTMLInputElement).checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(api.serverSetRemoteShelfReader).toHaveBeenCalledWith("b", true));
    expect(screen.getByText("サーバーを再起動すると、新しいライブラリを読めます")).toBeTruthy();
  });

  it("保存を頼む許可は、ライブラリを読める携帯にだけ付けられる", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote({
      devices: [
        admin,
        { ...phone, readsShelf: true, requestsSaves: false },
        { ...phone, id: "c", name: "予備", readsShelf: false, requestsSaves: false },
      ],
    }));
    api.serverSetRemoteSaveRequests.mockResolvedValue(undefined);
    renderSection();
    const toggle = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Pixelの保存" });
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "予備の保存" }).disabled).toBe(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(api.serverSetRemoteSaveRequests).toHaveBeenCalledWith("b", true));
  });

  const plan = { newWorksHours: 24, revisionDays: 7, dailySaves: 300 };
  const source = (key: "pixiv" | "fanbox", patch: object = {}) => ({
    source: key, connected: false, expired: false, ...plan, savedToday: 0, nextNewWorks: null, nextRevisions: null, lastNewWorks: null, lastRevisions: null, ...patch,
  });

  it("自動保存の様子を別の形で返す古いサーバーでも、画面を出す", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote({ version: "0.49.0", updatesOutdated: true }));
    renderSection();
    expect(await screen.findByText(/サーバーを新しいバージョンに更新すると/)).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: /自動保存する/ })).toBeNull();
  });

  it("サーバーの自動保存を入れ、取得元の接続を渡して消せる", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote({
      updates: {
        available: true, enabled: false, time: "03:00", checking: false,
        sources: [source("pixiv"), source("fanbox", {
          connected: true,
          lastNewWorks: { id: "a", source: "fanbox", newWorksOnly: true, startedAt: new Date(2026, 11, 22, 3, 5).getTime(), status: "completed", processed: 40, totals: 40, saved: 3, errors: 1, held: 2 },
        })],
      },
    }));
    renderSection();
    fireEvent.click(await screen.findByRole("switch", { name: /サーバーで作品を自動保存する/ }));
    await waitFor(() => expect(api.serverSetRemoteUpdates).toHaveBeenCalledWith({ enabled: true, time: "03:00", pixiv: plan, fanbox: plan }));
    expect(screen.getByText(/3作品を保存・保留 2件・失敗 1件/)).toBeTruthy();

    const share = screen.getByRole("button", { name: "pixiv の接続を渡す" });
    await waitFor(() => expect(share).toBeEnabled());
    fireEvent.click(share);
    await waitFor(() => expect(api.serverSetRemoteCredentials).toHaveBeenCalledWith("pixiv", true));

    const run = screen.getByRole("button", { name: "FANBOX の新作を今すぐ確認して保存" });
    await waitFor(() => expect(run).toBeEnabled());
    fireEvent.click(run);
    await waitFor(() => expect(api.serverRunRemoteUpdates).toHaveBeenCalledWith("fanbox"));

    const menu = screen.getByRole("button", { name: "FANBOX の接続の操作" });
    await waitFor(() => expect(menu).toBeEnabled());
    fireEvent.click(menu);
    fireEvent.click(await screen.findByRole("menuitem", { name: "接続を削除" }));
    fireEvent.click(await screen.findByRole("button", { name: "接続を削除" }));
    await waitFor(() => expect(api.serverSetRemoteCredentials).toHaveBeenCalledWith("fanbox", false));
  });

  it("取得元ごとの上限と開始時刻を変えられる", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote({
      updates: { available: true, enabled: true, time: "03:00", checking: false, sources: [source("pixiv", { connected: true, savedToday: 300 }), source("fanbox")] },
    }));
    renderSection();
    const limit = await screen.findByRole("textbox", { name: "pixivの1日の保存上限" });
    await waitFor(() => expect(limit).toBeEnabled());
    expect(screen.getByText("今日 300作品・上限に達しました")).toBeTruthy();
    fireEvent.change(limit, { target: { value: "50" } });
    fireEvent.blur(limit);
    await waitFor(() => expect(api.serverSetRemoteUpdates).toHaveBeenCalledWith({ enabled: true, time: "03:00", pixiv: { ...plan, dailySaves: 50 }, fanbox: plan }));
    const time = screen.getByLabelText("開始時刻");
    await waitFor(() => expect(time).toBeEnabled());
    fireEvent.change(time, { target: { value: "00:30" } });
    fireEvent.blur(time);
    await waitFor(() => expect(api.serverSetRemoteUpdates).toHaveBeenLastCalledWith({ enabled: true, time: "00:30", pixiv: plan, fanbox: plan }));
  });

  it("期限の切れた接続は、その行で渡し直せる", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote({
      updates: { available: true, enabled: true, time: "03:00", checking: false, sources: [source("pixiv", { connected: true, expired: true }), source("fanbox")] },
    }));
    renderSection();
    expect(await screen.findByRole("button", { name: "pixiv の接続を渡し直す" })).toBeTruthy();
    expect(screen.getByText(/1件の問題があります/)).toBeTruthy();
  });

  it("ライブラリを送る前は自動保存を入れられない", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote({
      updates: { available: false, enabled: false, time: "03:00", checking: false, sources: [source("pixiv"), source("fanbox")] },
    }));
    renderSection();
    expect(await screen.findByRole("switch", { name: /サーバーで作品を自動保存する/ })).toBeDisabled();
    expect(screen.getByText("ライブラリを同期すると使えます")).toBeTruthy();
    expect(screen.queryByLabelText("開始時刻")).toBeNull();
  });

  it("サーバーのバックアップの様子を見て、今すぐ作るよう頼める", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote({
      backup: { enabled: true, time: "04:00", keep: 7, weekly: 4, running: false, lastAt: null, copies: 0, failed: true, after: null },
    }));
    api.serverBackUpRemote.mockResolvedValue(undefined);
    renderSection();
    const card = (await screen.findByText("サーバーのバックアップ")).closest<HTMLElement>(".setting-row")!;
    expect(within(card).getByText("毎日 04:00")).toBeTruthy();
    expect(within(card).getByText("まだ作っていません")).toBeTruthy();
    expect(within(card).getByText(/前回は作れませんでした/)).toBeTruthy();
    const ask = within(card).getByRole("button", { name: "今すぐバックアップ" });
    await waitFor(() => expect(ask).toBeEnabled());

    api.serverRemoteStatus.mockResolvedValue(remote({
      backup: { enabled: false, time: "04:00", keep: 7, weekly: 4, running: true, lastAt: new Date().toISOString(), copies: 3, failed: false, after: null },
    }));
    fireEvent.click(ask);
    await waitFor(() => expect(api.serverBackUpRemote).toHaveBeenCalled());
    expect(await within(card).findByText("作っています")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "今すぐバックアップ" })).toBeDisabled();
  });

  it("届いていない通知の送り先だけを知らせる", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote({
      notify: [{ host: "ok.example.com", failed: false }, { host: "lost.example.com", failed: true }],
    }));
    renderSection();
    expect(await screen.findByText(/通知が届いていません（lost\.example\.com）/)).toBeTruthy();
    expect(screen.queryByText(/ok\.example\.com/)).toBeNull();
  });

  it.each([
    [{ state: "exited", code: 3 }, /後のコマンドが失敗しました（終了コード 3）/],
    [{ state: "failed" }, /後のコマンドを終えられませんでした/],
    [{ state: "exited", code: 0 }, null],
  ] as const)("バックアップ後のコマンドの結果 %o を出す", async (after, problem) => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote({
      backup: { enabled: true, time: "04:00", keep: 7, weekly: 4, running: false, lastAt: new Date().toISOString(), copies: 1, failed: false, after },
    }));
    renderSection();
    const card = (await screen.findByText("サーバーのバックアップ")).closest<HTMLElement>(".setting-row")!;
    if (problem) expect(within(card).getByText(problem)).toBeTruthy();
    else expect(within(card).queryByText(/後のコマンド/)).toBeNull();
  });

  it("checks for an update without applying it", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote());
    api.serverCheckRemoteUpdate.mockResolvedValue({});
    renderSection();
    await screen.findByText("Maple に接続しています");
    expect(screen.getByText("自動更新 3:00〜6:00")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /更新を確認/ }));
    await waitFor(() => expect(api.serverCheckRemoteUpdate).toHaveBeenCalled());
    expect(api.serverUpdateRemote).not.toHaveBeenCalled();
  });

  it("applies a new version when one is offered", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote({
      version: "0.35.0",
      update: { auto: true, window: "03:00-06:00", phase: { state: "idle" }, latest: "0.36.0", lastCheckedAt: null, lastError: null, lastAppliedAt: null, skipped: [] },
    }));
    api.serverUpdateRemote.mockResolvedValue(undefined);
    renderSection();
    expect(await screen.findByText("新しいバージョンがあります")).toBeTruthy();
    expect(screen.getByText("次の 3:00〜6:00 に自動で更新します。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /0\.36\.0 に更新/ }));
    await waitFor(() => expect(api.serverUpdateRemote).toHaveBeenCalled());
  });

  it("offers to retry and blocks server actions when the server is out of reach", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockRejectedValue("サーバーに接続できません");
    renderSection();
    expect(await screen.findByText("server.example に接続できません")).toBeTruthy();
    expect((screen.getByRole("button", { name: /今すぐ同期/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /携帯を追加/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("switch", { name: /自動で同期/ }) as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByRole("button", { name: "もう一度確認" })).toBeTruthy();
  });

  it("lets a lost registration be redone in place", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockRejectedValue("登録が残っていません。登録し直してください");
    renderSection();
    expect(await screen.findByText("server.example の登録が残っていません")).toBeTruthy();
    expect(screen.getByLabelText("新しい登録文字列")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "もう一度確認" })).toBeNull();
  });

  it("does not issue a pairing until the second step", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote());
    api.serverRemoteDevices.mockResolvedValue([admin, phone]);
    api.serverCreateReaderPairing.mockResolvedValue({ payload: "{\"version\":2}", expiresInSeconds: 600 });
    renderSection();
    await screen.findByText("Maple に接続しています");
    fireEvent.click(screen.getByRole("button", { name: /携帯を追加/ }));

    // アプリの QR だけが出ていて、次へ進むまで登録の鍵を発行しない。
    expect(await screen.findByRole("img", { name: "Android 版の配布ページ" })).toBeTruthy();
    expect(document.querySelectorAll("svg[aria-label]")).toHaveLength(1);
    expect(api.serverCreateReaderPairing).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "次へ" }));
    expect(await screen.findByRole("img", { name: "登録用の QR" })).toBeTruthy();
    expect(document.querySelectorAll("svg[aria-label]")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "登録文字列をコピー" })).toBeTruthy();
    expect(screen.getByText(/10分間有効/)).toBeTruthy();

    // 戻って進んでも、鍵を発行し直さない。
    fireEvent.click(screen.getByRole("button", { name: "戻る" }));
    fireEvent.click(await screen.findByRole("button", { name: "次へ" }));
    expect(await screen.findByRole("img", { name: "登録用の QR" })).toBeTruthy();
    expect(api.serverCreateReaderPairing).toHaveBeenCalledTimes(1);
  });

  it("登録文字列をコピーできないときは、QR の失敗と言わない", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote());
    api.serverRemoteDevices.mockResolvedValue([admin]);
    api.serverCreateReaderPairing.mockResolvedValue({ payload: "{\"version\":2}", expiresInSeconds: 600 });
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    try {
      renderSection();
      await screen.findByText("Maple に接続しています");
      fireEvent.click(screen.getByRole("button", { name: /携帯を追加/ }));
      fireEvent.click(await screen.findByRole("button", { name: "次へ" }));
      fireEvent.click(await screen.findByRole("button", { name: "登録文字列をコピー" }));
      expect(await screen.findByText("登録文字列をコピーできませんでした")).toBeTruthy();
      expect(screen.queryByText("QR を作成できませんでした")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "登録文字列をコピー" }));
      expect(await screen.findByRole("button", { name: "コピーしました" })).toBeTruthy();
      expect(screen.queryByText("登録文字列をコピーできませんでした")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says so when the phone has been registered", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote());
    api.serverRemoteDevices.mockResolvedValue([admin]);
    api.serverCreateReaderPairing.mockResolvedValue({ payload: "{\"version\":2}", expiresInSeconds: 600 });
    renderSection();
    await screen.findByText("Maple に接続しています");
    fireEvent.click(screen.getByRole("button", { name: /携帯を追加/ }));
    await waitFor(() => expect(api.serverRemoteDevices).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("button", { name: "次へ" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "次へ" }));
    expect(await screen.findByRole("img", { name: "登録用の QR" })).toBeTruthy();
    api.serverRemoteDevices.mockResolvedValue([admin, phone]);
    expect(await screen.findByText("「Pixel」を登録しました。", undefined, { timeout: 5_000 })).toBeTruthy();
    expect(screen.queryByRole("img", { name: "登録用の QR" })).toBeNull();
  });

  it("reports a failed action", async () => {
    api.serverStatus.mockResolvedValue(connected());
    api.serverRemoteStatus.mockResolvedValue(remote());
    api.serverSendNow.mockRejectedValue("送れませんでした");
    renderSection();
    await screen.findByText("Maple に接続しています");
    fireEvent.click(screen.getByRole("button", { name: /今すぐ同期/ }));
    expect(await screen.findByText("送れませんでした")).toBeTruthy();
  });
});

describe("remoteView", () => {
  const base = { name: "Maple", offline: false, registrationLost: false, sending: false, checkedAt: Date.now() };

  it("only says what it has confirmed", () => {
    expect(remoteView({ ...base, details: undefined }).headline).toBe("Maple を確認しています");
    expect(remoteView({ ...base, details: remote() })).toEqual({ tone: "ok", headline: "Maple に接続しています", summary: null });
  });

  it("does not call an update in progress a failure", () => {
    const applying = remote({ update: { auto: true, window: "03:00-06:00", phase: { state: "applying", version: "0.36.1" }, latest: "0.36.1", lastCheckedAt: null, lastError: null, lastAppliedAt: null } });
    expect(remoteView({ ...base, details: applying, offline: true }).headline).toBe("0.36.1 に更新しています");
  });

  it("does not offer a version that failed to start", () => {
    const skipped = remote({ version: "0.36.0", update: { auto: true, window: "03:00-06:00", phase: { state: "idle" }, latest: "0.36.1", lastCheckedAt: null, lastError: null, lastAppliedAt: null, skipped: ["0.36.1"] } });
    expect(remoteView({ ...base, details: skipped }).headline).toBe("Maple に接続しています");
  });
});

describe("nextAction", () => {
  it("points at one thing at a time", () => {
    expect(nextAction(undefined, 0)).toBeNull();
    expect(nextAction(remote({ shelf: null }), 0)).toBe("send");
    expect(nextAction(remote(), 0)).toBe("phone");
    expect(nextAction(remote(), 1)).toBeNull();
    expect(nextAction(remote({ version: "0.35.0" }), 1)).toBe("update");
  });
});
