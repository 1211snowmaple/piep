import { MantineProvider, Popover } from "@mantine/core";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SidebarItem } from "@/features/browser/downloadCandidates";
import { CandidateRow } from "./CandidateRow";

const theme = { components: { Popover: Popover.extend({ defaultProps: { hideDetached: false, transitionProps: { duration: 0 } } }) } };

function row(item: Partial<SidebarItem>) {
  const value = { id: "101", title: "雨の日の図書室", selected: true, ...item } as SidebarItem;
  return render(<MantineProvider theme={theme}><CandidateRow item={value} disabled={false} onToggle={() => {}} /></MantineProvider>);
}

describe("保存候補の行の状態", () => {
  it("状態が無いときも、札の入る行と左の印が同じ場所を取っている", () => {
    const { container } = row({});
    expect(container.querySelector(".candidate-row__facts")).toHaveTextContent(/^ID 101$/);
    expect(container.querySelector(".candidate-row__mark")).not.toBeEmptyDOMElement();
  });

  it.each([
    ["held", "保留"],
    ["downloading", "保存中"],
    ["success", "保存した"],
    ["skipped", "保存済み"],
    ["failed", "失敗"],
  ] as const)("%s は、文字で読める札を状態の欄に出す", (status, label) => {
    const { container } = row({ status });
    expect(container.querySelector(".candidate-row__facts")).toHaveTextContent(label);
  });

  it("失敗の理由は行に出さず、札から開いて全文を読める", async () => {
    const reason = "本文を取得できませんでした。".repeat(12);
    row({ status: "failed", error: reason });
    expect(screen.queryByText(reason)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "雨の日の図書室の状態の詳細" }));
    await waitFor(() => expect(screen.getByText(reason)).toBeVisible());
  });
});
