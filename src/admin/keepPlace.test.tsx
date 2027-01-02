import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useEntryState, useFocusMemory, useScrollMemory } from "./keepPlace";

function List({ items }: { items: string[] }) {
  useFocusMemory();
  return (
    <main className="adm-main">
      <h1>端末</h1>
      {items.length > 0 && <table><tbody>{items.map((item) => <tr key={item}><td><button type="button">{item}</button></td></tr>)}</tbody></table>}
    </main>
  );
}

it("操作した行が消えたら、同じ位置に来た行の操作へ、無くなれば見出しへ焦点を移す", async () => {
  const view = render(<List items={["一", "二", "三"]} />);
  act(() => screen.getByRole("button", { name: "二" }).focus());
  view.rerender(<List items={["一", "三"]} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "三" })).toHaveFocus());
  view.rerender(<List items={["一"]} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "一" })).toHaveFocus());
  view.rerender(<List items={[]} />);
  await waitFor(() => expect(screen.getByRole("heading", { name: "端末" })).toHaveFocus());
});

function Filter() {
  const [only, setOnly] = useEntryState<boolean>("only", false);
  return <input type="checkbox" checked={only} onChange={(event) => setOnly(event.currentTarget.checked)} />;
}

it("絞り込みは、その履歴の項目に覚えて、戻ったときに同じ中身を出す", () => {
  window.history.replaceState({ y: 30 }, "", "#records");
  const first = render(<Filter />);
  fireEvent.click(screen.getByRole("checkbox"));
  expect(window.history.state).toEqual({ y: 30, only: true });
  first.unmount();
  const again = render(<Filter />);
  expect(screen.getByRole("checkbox")).toBeChecked();
  again.unmount();
  window.history.replaceState(null, "", "#overview");
  render(<Filter />);
  expect(screen.getByRole("checkbox")).not.toBeChecked();
});

function Place({ page }: { page: string }) {
  useScrollMemory(page);
  return null;
}

it("別のページへ戻るときは、そのページに入れ替わってから位置を戻す", () => {
  const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  window.history.replaceState(null, "", "#records");
  const view = render(<Place page="records" />);
  scrollTo.mockClear();
  window.history.replaceState({ y: 450 }, "", "#autosave");
  window.dispatchEvent(new PopStateEvent("popstate"));
  expect(scrollTo).not.toHaveBeenCalled();
  view.rerender(<Place page="autosave" />);
  expect(scrollTo).toHaveBeenCalledWith({ top: 450 });
});
