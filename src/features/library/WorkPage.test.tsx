import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppRouter } from "@/app/router";
import { WorkspaceProvider } from "@/app/WorkspaceContext";
import { getDemoReader } from "@/mocks/demoData";
import { initializeIpc } from "@/services/ipc";
import WorkPage from "./WorkPage";

vi.mock("@/features/library/ShelfWorkPage", async (importOriginal) => {
  const { ShelfWorkPage } = await importOriginal<typeof import("./ShelfWorkPage")>();
  return {
    ShelfWorkPage: ({ workId }: { workId: string }) =>
      workId.startsWith("0195") ? <p>ライブラリの作品 {workId}</p> : <ShelfWorkPage workId={workId} />,
  };
});

function renderWork(hash: string) {
  window.location.hash = hash;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><QueryClientProvider client={client}><ModalsProvider><AppRouter><WorkspaceProvider><WorkPage /></WorkspaceProvider></AppRouter></ModalsProvider></QueryClientProvider></MantineProvider>);
}

describe("WorkPage", () => {
  beforeEach(() => initializeIpc(true));
  afterEach(() => initializeIpc(true));

  it("opens a work of the shelf by its id", async () => {
    renderWork("#/works/0195F1C2-0000-7000-8000-000000000001");
    expect(await screen.findByText("ライブラリの作品 0195f1c2-0000-7000-8000-000000000001")).toBeInTheDocument();
  });

  // 作品を番号で指すのはプレビューの見本だけ。アプリでは番号の作品を開かない。
  it("does not open a work by an old number in the app", async () => {
    renderWork("#/works/101");
    expect(await screen.findByText("作品が見つかりません")).toBeInTheDocument();
  });

  it("shows the sample work by its number in the browser preview", async () => {
    initializeIpc(false);
    renderWork("#/works/101");
    const title = getDemoReader("101").download.title;
    const heading = await screen.findByRole("heading", { name: title });
    expect(heading).toHaveClass("work-hero__title");
    expect(heading).not.toHaveClass("line-clamp-2");
    expect(screen.getByRole("button", { name: "更新を確認" })).toBeDisabled();
    fireEvent.click(screen.getByRole("tab", { name: "本文" }));
    expect(await screen.findByText("雨音が止んだのは、図書室の時計が午後五時を指す少し前だった。")).toBeInTheDocument();
  });
});
