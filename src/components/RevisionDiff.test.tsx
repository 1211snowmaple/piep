import { fireEvent, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { afterEach, expect, it, vi } from "vitest";
import { RevisionDiff } from "./RevisionDiff";

const filler = Array.from({ length: 12 }, (_, index) => `変わらない段落${index}です。\n`).join("");
const before = `一つ目の文。\n${filler}二つ目の文。\n${filler}三つ目の文。\n`;
const after = `一つ目を直した文。\n${filler}二つ目を直した文。\n${filler}三つ目を直した文。\n`;

afterEach(() => vi.restoreAllMocks());

it("広げても同じ変更から続き、端に着いてもキーで戻れる", async () => {
  // jsdom は大きさを測れない。枠の高さだけ与えて、印が見えている扱いにする。
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
  render(<MantineProvider env="test"><RevisionDiff beforeVersion={1} afterVersion={2} beforeText={before} afterText={after} /></MantineProvider>);
  const next = await screen.findByRole("button", { name: "次の変更" });
  fireEvent.click(next);
  fireEvent.click(next);
  const place = screen.getByLabelText(/か所中2か所目の変更/).getAttribute("aria-label")!;

  fireEvent.click(screen.getByRole("button", { name: "窓いっぱいに広げる" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByLabelText(place)).toBeVisible();
  const text = dialog.getByRole("region", { name: /本文差分/ });
  expect(text).toHaveFocus();

  for (let step = 0; step < 20; step += 1) fireEvent.keyDown(text, { key: "n" });
  const last = dialog.getByRole("button", { name: "次の変更" });
  expect(last).toHaveAttribute("aria-disabled", "true");
  expect(last).toBeEnabled();
  fireEvent.keyDown(last, { key: "p" });
  expect(last).not.toHaveAttribute("aria-disabled");
});
