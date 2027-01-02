import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminApi, type AdminStatus, type AdminWatch } from "../api";
import { watchCount, WatchesPage } from "./WatchesPage";

beforeEach(() => window.history.replaceState(null, ""));
afterEach(() => vi.restoreAllMocks());

const watch = (name: string, overrides: Partial<AdminWatch> = {}): AdminWatch => ({ kind: "author", source: "pixiv", sourceKey: name, name, watching: true, checkedAt: null, foundAt: null, errors: 0, ...overrides });

/** サーバーの代わり。頼まれた入切を覚え、読み直しにはその値を返す。 */
function show(initial: AdminWatch[]) {
  let kept = initial;
  vi.spyOn(adminApi, "status").mockResolvedValue({ updates: { available: true, enabled: false, sources: [] } } as unknown as AdminStatus);
  const read = vi.spyOn(adminApi, "watches").mockImplementation(async () => kept);
  const set = vi.spyOn(adminApi, "setWatch").mockImplementation(async ({ sourceKey, watching }) => { kept = kept.map((item) => item.sourceKey === sourceKey ? { ...item, watching } : item); });
  render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><WatchesPage go={() => undefined} /></QueryClientProvider></MantineProvider>);
  return { read, set };
}

const rows = async () => within(await screen.findByRole("table")).getAllByRole("switch").map((item) => item.getAttribute("aria-label"));

it("入切を送り、オフにした相手も並べたままにする", async () => {
  const { set } = show([watch("あ"), watch("い", { kind: "series" })]);
  await userEvent.click(await screen.findByRole("switch", { name: "あの更新監視" }));
  expect(set).toHaveBeenCalledExactlyOnceWith({ kind: "author", source: "pixiv", sourceKey: "あ", watching: false });
  expect(screen.getByRole("switch", { name: "あの更新監視" })).not.toBeChecked();
  expect(await screen.findByText("シリーズ 1件")).toBeInTheDocument();
  expect(await rows()).toHaveLength(2);
});

it("続けて押した分は順に送り、全部送り終えるまで読み直さない", async () => {
  const { read, set } = show([watch("あ"), watch("い")]);
  let finish = () => {};
  set.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  await userEvent.click(await screen.findByRole("switch", { name: "あの更新監視" }));
  await userEvent.click(screen.getByRole("switch", { name: "いの更新監視" }));
  expect(set).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledOnce();
  finish();
  await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
});

it("変えられなければ、元の値に戻す", async () => {
  const { set } = show([watch("あ")]);
  set.mockRejectedValueOnce(new Error("届かない"));
  await userEvent.click(await screen.findByRole("switch", { name: "あの更新監視" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "あの更新監視" })).toBeChecked());
});

it("名前と状態で絞り込み、無ければ条件を外せる", async () => {
  show([watch("Minato"), watch("sui", { watching: false }), watch("連作", { kind: "series", errors: 3 }), watch("一度だけ", { errors: 1 })]);
  const select = await screen.findByRole("combobox", { name: "表示する相手", hidden: true });
  await userEvent.selectOptions(select, "off");
  expect(await rows()).toEqual(["suiの更新監視"]);
  await userEvent.selectOptions(select, "failing");
  expect(await rows()).toEqual(["連作の更新監視"]);
  await userEvent.selectOptions(select, "all");
  await userEvent.type(screen.getByRole("searchbox", { name: "名前で絞り込む" }), "minato");
  expect(await rows()).toEqual(["Minatoの更新監視"]);
  await userEvent.type(screen.getByRole("searchbox", { name: "名前で絞り込む" }), "x");
  await userEvent.click(screen.getByRole("button", { name: "条件をすべて解除" }));
  expect(await rows()).toHaveLength(4);
});

it("多いときは残りの数を言い、押すと全部並べる", async () => {
  show(Array.from({ length: 130 }, (_, index) => watch(`作者${index}`)));
  expect(await rows()).toHaveLength(100);
  await userEvent.click(screen.getByRole("button", { name: "残り30件も表示" }));
  expect(await rows()).toHaveLength(130);
});

it("数は監視中の分だけを言う", () => {
  expect(watchCount([])).toBe("監視している相手はいません");
  expect(watchCount([watch("あ", { watching: false })])).toBe("すべてオフです");
  expect(watchCount([watch("あ"), watch("い", { watching: false }), watch("う", { kind: "series" })])).toBe("作者 1人・シリーズ 1件");
});
