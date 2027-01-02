import { StrictMode } from "react";
import { MantineProvider } from "@mantine/core";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { theme } from "@/theme";
import { APP_UPDATE_CHECK_KEY } from "@/features/settings/appUpdate";

const checkForAppUpdate = vi.fn();
const downloadAppUpdate = vi.fn();
const installAppUpdate = vi.fn();
const pendingAppUpdate = vi.fn();
vi.mock("@/services/appUpdateApi", () => ({
  checkForAppUpdate: () => checkForAppUpdate(),
  downloadAppUpdate: (...args: unknown[]) => downloadAppUpdate(...args),
  installAppUpdate: (...args: unknown[]) => installAppUpdate(...args),
  pendingAppUpdate: () => pendingAppUpdate(),
}));

import { AppUpdateCard } from "@/features/settings/AppUpdateCard";

function renderCard(runtime = true) {
  render(<MantineProvider theme={theme}><AppUpdateCard runtime={runtime} /></MantineProvider>);
}

describe("AppUpdateCard", () => {
  beforeEach(() => {
    window.localStorage.removeItem(APP_UPDATE_CHECK_KEY);
    checkForAppUpdate.mockReset();
    downloadAppUpdate.mockReset();
    installAppUpdate.mockReset();
    pendingAppUpdate.mockReset().mockReturnValue(null);
  });

  it("says the app is current when nothing newer is published", async () => {
    checkForAppUpdate.mockResolvedValue(null);
    renderCard();
    expect(await screen.findByText("最新です")).toBeInTheDocument();
  });

  // 見つけただけでは何も起きない。入れ替えは押したときだけ。
  it("offers the new version without installing it until asked", async () => {
    checkForAppUpdate.mockResolvedValue({ version: "0.8.0", date: null, body: "変更点いろいろ" });
    let finish = () => {};
    downloadAppUpdate.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    renderCard();

    expect(await screen.findByText("0.8.0に更新できます")).toBeInTheDocument();
    expect(screen.getByText("変更点いろいろ")).toBeInTheDocument();
    expect(downloadAppUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "ダウンロード" }));
    await waitFor(() => expect(downloadAppUpdate).toHaveBeenCalledTimes(1));
    finish();
    const restart = await screen.findByRole("button", { name: "再起動して更新" });
    // 落とし終えても勝手には閉じない。閉じるのは押したときだけ。
    expect(installAppUpdate).not.toHaveBeenCalled();
    installAppUpdate.mockResolvedValue(undefined);
    fireEvent.click(restart);
    await waitFor(() => expect(installAppUpdate).toHaveBeenCalledOnce());
  });

  it("offers the restart again after leaving the page without downloading twice", async () => {
    pendingAppUpdate.mockReturnValue({ update: { version: "0.8.0", date: null, body: "" }, done: Promise.resolve() });
    renderCard();
    expect(await screen.findByRole("button", { name: "再起動して更新" })).toBeInTheDocument();
    expect(checkForAppUpdate).not.toHaveBeenCalled();
    expect(downloadAppUpdate).not.toHaveBeenCalled();
  });

  it("explains an installer that could not start", async () => {
    pendingAppUpdate.mockReturnValue({ update: { version: "0.8.0", date: null, body: "" }, done: Promise.resolve() });
    installAppUpdate.mockRejectedValue(new Error("起動できない"));
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "再起動して更新" }));
    expect(await screen.findByText(/更新を始められませんでした/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "更新を確認" })).toBeEnabled();
  });

  it("keeps an installation and its restart action visible when checking again", async () => {
    checkForAppUpdate.mockResolvedValue({ version: "0.8.0", date: null, body: "更新内容" });
    let finish!: () => void;
    downloadAppUpdate.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "ダウンロード" }));
    await waitFor(() => expect(downloadAppUpdate).toHaveBeenCalledOnce());

    const check = screen.getByRole("button", { name: "更新を確認" });
    expect(check).toBeDisabled();
    fireEvent.click(check);
    expect(checkForAppUpdate).toHaveBeenCalledOnce();
    expect(screen.getByText("ダウンロードしています")).toBeInTheDocument();

    await act(async () => finish());
    expect(await screen.findByRole("button", { name: "再起動して更新" })).toBeInTheDocument();
    expect(check).toBeDisabled();
  });

  // 署名鍵が未設定のときは、原因の分からない失敗にしない。
  it("explains a failed check instead of showing the raw error alone", async () => {
    checkForAppUpdate.mockRejectedValue(new Error("failed to parse pubkey"));
    renderCard();
    expect(await screen.findByText(/署名鍵/)).toBeInTheDocument();
  });

  it("shows a network failure as unknown and clears it after a successful retry", async () => {
    checkForAppUpdate.mockRejectedValueOnce(new Error("error sending request for url"));
    checkForAppUpdate.mockResolvedValueOnce(null);
    renderCard();

    expect(await screen.findByText("更新を確認できませんでした")).toBeInTheDocument();
    expect(screen.queryByText("最新です")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更新を確認" }));
    expect(await screen.findByText("最新です")).toBeInTheDocument();
    expect(screen.queryByText("更新できませんでした")).toBeNull();
  });

  it("distinguishes an unpublished release from a successful current-version check", async () => {
    checkForAppUpdate.mockRejectedValue(new Error("404 Not Found"));
    renderCard();

    expect(await screen.findByText(/配布されている更新は、まだありません/)).toBeInTheDocument();
    expect(screen.queryByText("最新です")).toBeNull();
    expect(screen.queryByText("更新できませんでした")).toBeNull();
  });

  it("remembers that the launch check was turned off", async () => {
    checkForAppUpdate.mockResolvedValue(null);
    renderCard();
    fireEvent.click(await screen.findByRole("switch", { name: /起動時に更新を確認/ }));
    expect(window.localStorage.getItem(APP_UPDATE_CHECK_KEY)).toBe("0");
  });

  // StrictMode は effect を一度剥がしてから付け直す。剥がれたことだけを
  // 覚えて立て直さないと、二度目のマウントが自分を「もう居ない」と見なし、
  // 確認結果がどこにも届かないまま回り続ける。
  it("still reports the result after StrictMode remounts it", async () => {
    checkForAppUpdate.mockResolvedValue(null);
    render(<StrictMode><MantineProvider theme={theme}><AppUpdateCard runtime /></MantineProvider></StrictMode>);
    expect(await screen.findByText("最新です")).toBeInTheDocument();
  });

  // プレビューには入れ替える実行ファイルがないので、確認そのものを試みない。
  it("does not check in the browser preview", async () => {
    renderCard(false);
    await waitFor(() => expect(screen.getByText(/ブラウザプレビュー/)).toBeInTheDocument());
    expect(checkForAppUpdate).not.toHaveBeenCalled();
  });
});
