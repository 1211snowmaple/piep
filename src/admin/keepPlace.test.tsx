import { act, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { useFocusMemory } from "./keepPlace";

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
