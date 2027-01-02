import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReaderRail } from "./ReaderRail";

const onPreview = vi.fn();
const onCommit = vi.fn();
const onTap = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  HTMLElement.prototype.setPointerCapture = () => undefined;
  // 高さ 400 の列。進み具合 0.5 なら、つまみの中心は 200。
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ top: 0, height: 400, left: 0, width: 3, right: 3, bottom: 400, x: 0, y: 0, toJSON: () => ({}) });
  render(<ReaderRail progress={0.5} interactive label="50%" onPreview={onPreview} onCommit={onCommit} onTap={onTap} />);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const rail = () => screen.getByRole("slider");
const press = (from: number, ...to: number[]) => {
  fireEvent.pointerDown(rail(), { clientY: from, pointerId: 1 });
  for (const y of to) fireEvent.pointerMove(rail(), { clientY: y, pointerId: 1 });
  fireEvent.pointerUp(rail(), { clientY: to[to.length - 1] ?? from, pointerId: 1 });
  fireEvent.click(rail(), { clientY: to[to.length - 1] ?? from });
};

it("つまみの外をただ押しても位置を変えず、本文を押したのと同じに扱う", () => {
  press(360);
  expect(onPreview).not.toHaveBeenCalled();
  expect(onCommit).not.toHaveBeenCalled();
  expect(onTap).toHaveBeenCalledOnce();
});

it("つまみを持つか、上下に動かすと位置を変える", () => {
  // つまんだだけでは動かない。中心から 15 ずれてつまんでも、動いた分だけ動く。
  press(215);
  expect(onPreview).not.toHaveBeenCalled();
  expect(onCommit).not.toHaveBeenCalled();
  press(215, 255);
  expect(onCommit).toHaveBeenLastCalledWith(0.6);
  press(300, 320);
  expect(onCommit).toHaveBeenLastCalledWith(0.8);
  expect(onTap).not.toHaveBeenCalled();
});
