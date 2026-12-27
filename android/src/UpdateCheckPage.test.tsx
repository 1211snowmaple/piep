import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UpdateCheckPage } from "./UpdateCheckPage";

const api = vi.hoisted(() => ({ invoke: vi.fn(), shelf: { libraryId: "shelf" } as object | null }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke }));
vi.mock("./pcApi", () => ({ pcErrorMessage: (error: { message: string }) => error.message }));
vi.mock("./shelf", () => ({ connectedShelf: () => api.shelf, connectedShelfKey: () => api.shelf ? "shelf" : null }));
vi.mock("./workList", () => ({ statusQueryKey: ["pc-status"] }));

const check = (patch: object = {}) => ({ allowed: true, sources: ["pixiv", "fanbox"], checking: false, last: null, ...patch });
const pixiv = { source: "pixiv", status: "completed", processed: 1200, totals: 1200, saved: 3, errors: 1 };
let answers: Record<string, () => Promise<unknown>>;

/** サーバーの返事を待つ間だけ出る文。 */
const asking = "サーバーに確かめています。";

async function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenList = vi.fn();
  render(<QueryClientProvider client={client}><UpdateCheckPage onShowWorks={vi.fn()} onOpenList={onOpenList} /></QueryClientProvider>);
  // 返事が画面に出るまで待つ。決まった時間だけ待つと、混んでいるときに間に合わない。
  if (api.shelf) expect(screen.getByText(asking)).toBeTruthy();
  await waitFor(() => expect(screen.queryByText(asking)).toBeNull());
  return { onOpenList };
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
  fireEvent.click(button("改稿も"));
  await act(async () => { fireEvent.click(button("確認を始める")); });
  expect(api.invoke).toHaveBeenCalledWith("pc_start_update_check", { library: { libraryId: "shelf" }, newWorksOnly: false });
  expect(button("確認しています").disabled).toBe(true);
  expect(screen.getAllByText("待っています")).toHaveLength(2);
});

it("取得元ごとの結果と、接続が切れている理由を出す", async () => {
  answers.pc_update_check = () => Promise.resolve(check({ sources: ["pixiv"], last: { startedAt: 0, newWorksOnly: true, runs: [pixiv, { ...pixiv, source: "fanbox", status: "auth_required", processed: 0 }] } }));
  await show();
  expect(screen.getByText("完了")).toBeTruthy();
  expect(screen.getByText("1,200 / 1,200")).toBeTruthy();
  expect(screen.getByText(/接続が切れています/)).toBeTruthy();
  expect(screen.getByText(/新作だけ$/, { selector: "p" })).toBeTruthy();
});

it("始められなかった理由を出す", async () => {
  await show();
  answers.pc_start_update_check = () => Promise.reject({ message: "つながりません" });
  await act(async () => { fireEvent.click(button("確認を始める")); });
  expect(screen.getByRole("alert").textContent).toBe("つながりません");
  expect(button("確認を始める").disabled).toBe(false);
});

it("始められないときは理由を出し、一覧から選ぶ入口は残す", async () => {
  for (const [patch, reason] of [[{ allowed: false }, /まだ始められません/], [{ sources: [] }, /取得元の接続がありません/]] as const) {
    answers.pc_update_check = () => Promise.resolve(check(patch));
    await show();
    expect(screen.getByText(reason)).toBeTruthy();
    expect(button("確認を始める").disabled).toBe(true);
    cleanup();
  }
  const { onOpenList } = await show();
  fireEvent.click(button("フォロー新着"));
  expect(onOpenList).toHaveBeenCalledWith("https://www.pixiv.net/novel/bookmark_new.php");
});

it("終わった確認を画面で見たら、同じ結果を知らせない", async () => {
  const seen = vi.fn();
  window.piepAndroidNotices = { seen } as unknown as typeof window.piepAndroidNotices;
  try {
    const last = { startedAt: 7, newWorksOnly: true, runs: [pixiv] };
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
