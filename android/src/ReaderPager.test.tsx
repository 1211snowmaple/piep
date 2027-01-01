import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ReaderPager } from "./ReaderPager";

afterEach(cleanup);

it("番号を打つ欄は、端末の「戻る」で欄だけを閉じる", () => {
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  render(<ReaderPager page={1} pageCount={5} disabled={false} onChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "2ページ" }));
  expect(screen.getByLabelText("移動先のページ")).toBeInstanceOf(HTMLInputElement);
  act(() => { expect((window as Window & { piepAndroidLayerBack?: () => boolean }).piepAndroidLayerBack?.()).toBe(true); });
  expect(screen.queryByLabelText("移動先のページ")).toBeNull();
});
