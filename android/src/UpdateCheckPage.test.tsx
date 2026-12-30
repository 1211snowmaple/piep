import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UpdateCheckPage } from "./UpdateCheckPage";

const api = vi.hoisted(() => ({ invoke: vi.fn(), shelf: { libraryId: "shelf" } as object | null }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke }));
vi.mock("./pcApi", () => ({ pcErrorMessage: (error: { message: string }) => error.message }));
vi.mock("./shelf", () => ({ connectedShelf: () => api.shelf, connectedShelfKey: () => api.shelf ? "shelf" : null }));
vi.mock("./workList", () => ({ statusQueryKey: ["pc-status"] }));

const check = (patch: object = {}) => ({ allowed: true, sources: ["pixiv", "fanbox"], checking: false, next: null, last: null, ...patch });
const pixiv = { source: "pixiv", newWorksOnly: true, status: "completed", processed: 1200, totals: 1200, saved: 3, errors: 1 };
let answers: Record<string, () => Promise<unknown>>;

/** サーバーの返事を待つ間だけ出る文。 */
const asking = "読み込んでいます。";

async function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><UpdateCheckPage onShowWorks={vi.fn()} /></QueryClientProvider>);
  // 返事が画面に出るまで待つ。決まった時間だけ待つと、混んでいるときに間に合わない。
  if (api.shelf) expect(screen.getByText(asking)).toBeTruthy();
  await waitFor(() => expect(screen.queryByText(asking)).toBeNull());
}
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

beforeEach(() => {
  vi.resetAllMocks();
  api.shelf = { libraryId: "shelf" };
  answers = { pc_update_check: () => Promise.resolve(check()), pc_start_update_check: () => Promise.resolve(check({ checking: true })) };
  api.invoke.mockImplementation((command: string) => answers[command]());
});
afterEach(cleanup);

it("選んだ範囲で確認を始め、動いている間は重ねて始められない", async () => {
  await show();
  expect(screen.getAllByText("未確認")).toHaveLength(2);
  fireEvent.click(button("新作と改稿"));
  await act(async () => { fireEvent.click(button("確認を開始")); });
  expect(api.invoke).toHaveBeenCalledWith("pc_start_update_check", { library: { libraryId: "shelf" }, newWorksOnly: false });
  expect(screen.queryByRole("button", { name: "確認を開始" })).toBeNull();
  expect(screen.getAllByText("待機中")).toHaveLength(2);
  answers.pc_cancel_update_check = () => Promise.resolve(check());
  await act(async () => { fireEvent.click(button("確認を中止")); });
  expect(button("確認を開始").disabled).toBe(false);
});

it("取得元ごとの結果と、接続が切れている理由を出す", async () => {
  answers.pc_update_check = () => Promise.resolve(check({ sources: ["pixiv"], last: { startedAt: 0, runs: [pixiv, { ...pixiv, source: "fanbox", status: "auth_required", processed: 0 }] } }));
  await show();
  expect(screen.getByText("確認しました")).toBeTruthy();
  expect(screen.getByText("1,200 / 1,200")).toBeTruthy();
  expect(screen.getByText(/接続が切れています/)).toBeTruthy();
  expect(screen.getAllByText("新作", { selector: ".update-kind" })).toHaveLength(2);
});

it("始められなかった理由を出す", async () => {
  await show();
  answers.pc_start_update_check = () => Promise.reject({ message: "つながりません" });
  await act(async () => { fireEvent.click(button("確認を開始")); });
  expect(screen.getByRole("alert").textContent).toBe("つながりません");
  expect(button("確認を開始").disabled).toBe(false);
});

it("始められないときは理由を出す", async () => {
  for (const [patch, reason] of [[{ allowed: false }, /確認を始められません/], [{ sources: [] }, /取得元に接続していません/]] as const) {
    answers.pc_update_check = () => Promise.resolve(check(patch));
    await show();
    expect(screen.getByText(reason)).toBeTruthy();
    expect(button("確認を開始").disabled).toBe(true);
    cleanup();
  }
});

it("終わった確認を画面で見たら、同じ結果を知らせない", async () => {
  const seen = vi.fn();
  window.piepAndroidNotices = { seen } as unknown as typeof window.piepAndroidNotices;
  try {
    const last = { startedAt: 7, runs: [pixiv] };
    answers.pc_update_check = () => Promise.resolve(check({ checking: true, last }));
    await show();
    expect(seen).not.toHaveBeenCalled();
    cleanup();
    answers.pc_update_check = () => Promise.resolve(check({ last }));
    await show();
    expect(seen.mock.calls).toEqual([["checks", 7], ["works", 7]]);
  } finally {
    delete window.piepAndroidNotices;
  }
});
