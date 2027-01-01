import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ReturnFocus } from "./ReturnFocus";

function Page({ open }: { open: boolean }) {
  return <><button>開く</button><input aria-label="ほか" />{open && <div><ReturnFocus /><input aria-label="窓の中" /></div>}</>;
}

it("窓が消えたら、開く前の所へ焦点を戻す。ほかへ移した焦点は奪わない", () => {
  vi.useFakeTimers();
  try {
    const { rerender } = render(<Page open={false} />);
    screen.getByText("開く").focus();
    rerender(<Page open />);
    screen.getByLabelText("窓の中").focus();
    rerender(<Page open={false} />);
    act(() => { vi.runAllTimers(); });
    expect(document.activeElement).toBe(screen.getByText("開く"));

    rerender(<Page open />);
    screen.getByLabelText("ほか").focus();
    rerender(<Page open={false} />);
    act(() => { vi.runAllTimers(); });
    expect(document.activeElement).toBe(screen.getByLabelText("ほか"));
  } finally { vi.useRealTimers(); }
});
