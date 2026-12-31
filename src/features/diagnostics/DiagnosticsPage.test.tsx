import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AppRouter } from "@/app/router";
import { initializeIpc } from "@/services/ipc";
import { shelfVerify } from "@/services/shelfHealthApi";
import DiagnosticsPage from "./DiagnosticsPage";

beforeEach(() => initializeIpc(false));
afterEach(() => initializeIpc(true));

it("プレビューでも棚の診断、プロフィール、原寸画像の状態を表示する", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MantineProvider>
      <ModalsProvider>
        <QueryClientProvider client={client}>
          <AppRouter><DiagnosticsPage /></AppRouter>
        </QueryClientProvider>
      </ModalsProvider>
    </MantineProvider>,
  );
  expect(await screen.findByText("索引と台帳")).toBeInTheDocument();
  expect(await screen.findByText("一部しか保存できていない作品")).toBeInTheDocument();
  expect(screen.getByText("2作品")).toBeInTheDocument();
  expect(await screen.findByText("作者・シリーズ情報")).toBeInTheDocument();
  expect(await screen.findByText("画像の画質")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "残件を修復" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "原寸に取り直す" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "照合する" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "再確認" })).toBeEnabled();
  expect(screen.getByText(/プレビューではライブラリの照合・保守/)).toBeVisible();
});

it("プレビューの未対応操作を呼び出すとエラーを返す", async () => {
  await expect(shelfVerify()).rejects.toThrow(/プレビューではこの操作を実行できません/);
});
