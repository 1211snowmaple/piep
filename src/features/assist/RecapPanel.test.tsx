import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ loadNote: vi.fn(), recapPrevious: vi.fn(), unavailableReason: undefined as string | undefined }));
vi.mock("@/features/assist/useAssist", () => ({
  useAssist: () => ({
    engine: mocks.unavailableReason ? { model: "test-model" } : null,
    body: Boolean(mocks.unavailableReason),
    settings: undefined,
    unavailableReason: mocks.unavailableReason,
  }),
}));
vi.mock("@/app/PageAssistContext", () => ({ usePageAssist: () => false }));
vi.mock("@/app/router", () => ({ useAppNavigate: () => vi.fn() }));
vi.mock("@/services/assistApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/assistApi")>()),
  loadNote: mocks.loadNote,
  recapPrevious: mocks.recapPrevious,
}));
import { RecapPanel } from "@/features/assist/RecapPanel";
afterEach(() => {
  mocks.unavailableReason = undefined;
  vi.clearAllMocks();
});

function recapView() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<MantineProvider><QueryClientProvider client={client}><RecapPanel currentId="w-2" previous={{ id: "w-1", title: "前話" }} /></QueryClientProvider></MantineProvider>);
}

it("reads the saved recap context without generating a new answer", async () => {
  const text = "前話の主欄。\n\n［本文の末尾・確認用の原文］\n\n原文にある欄名。";
  mocks.loadNote.mockResolvedValue({ text, sourceTail: "前話の末尾原文。 \t", modelId: "test-model", promptVersion: "reader_recap/v11" });
  recapView();
  expect(await screen.findByText((_, element) => element?.textContent === text)).toBeVisible();
  expect(mocks.loadNote).toHaveBeenCalledWith("work", "w-2:w-1", "recap", null);
  expect(screen.getByText("本文末尾の原文を確認").closest("details")).not.toHaveAttribute("open");
  expect(screen.getByText((_, element) => element?.textContent === "前話の末尾原文。 \t")).not.toBeVisible();
  expect(mocks.recapPrevious).not.toHaveBeenCalled();
});

it("プレビューでも入口を表示してデスクトップ版を案内する", async () => {
  mocks.unavailableReason = "AI機能はデスクトップアプリで利用できます";
  mocks.loadNote.mockResolvedValue(null);
  recapView();
  const trigger = screen.getByRole("button", { name: "前回のあらすじで使えるAI機能" });
  fireEvent.click(trigger);
  const generate = await screen.findByRole("menuitem", { name: /前の話を思い出す/ });
  expect(generate).toBeDisabled();
  expect(generate).toHaveTextContent(mocks.unavailableReason);
  expect(mocks.recapPrevious).not.toHaveBeenCalled();
});
