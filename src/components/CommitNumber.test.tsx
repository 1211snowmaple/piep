import { fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { expect, it, vi } from "vitest";
import { CommitNumber } from "./CommitNumber";

it("打ち終えてから一度だけ知らせ、範囲の外は近い端に置き換えて見せる", () => {
  const onCommit = vi.fn();
  render(<MantineProvider><CommitNumber label="上限" value={300} min={1} max={10_000} onCommit={onCommit} /></MantineProvider>);
  const field = screen.getByLabelText("上限");
  fireEvent.change(field, { target: { value: "50000" } });
  expect(onCommit).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(onCommit).toHaveBeenCalledExactlyOnceWith(10_000);
  expect(field).toHaveValue("10,000");
  fireEvent.blur(field);
  expect(onCommit).toHaveBeenCalledOnce();
  fireEvent.change(field, { target: { value: "0" } });
  fireEvent.blur(field);
  expect(field).toHaveValue("300");
  fireEvent.change(field, { target: { value: "" } });
  fireEvent.blur(field);
  expect(field).toHaveValue("300");
  expect(onCommit).toHaveBeenCalledOnce();
});
