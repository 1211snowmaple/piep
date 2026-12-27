import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SavesPageState } from "./appHistory";
import type { PcConnectionStatus } from "./pcApi";
import { SaveRequestsPage } from "./SaveRequestsPage";
import { requestSaves, saveState, saveTargetFrom } from "./saveRequests";

const api = vi.hoisted(() => ({ invoke: vi.fn(), lookupPcWork: vi.fn(), shelf: { libraryId: "shelf" } as object | null }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke }));
vi.mock("./pcApi", () => ({ lookupPcWork: api.lookupPcWork, pcErrorMessage: (error: { message: string }) => error.message }));
vi.mock("./shelf", () => ({ connectedShelf: () => api.shelf, connectedShelfKey: () => api.shelf ? "shelf" : null }));
vi.mock("./workList", () => ({ statusQueryKey: ["pc-status"] }));

const status = { paired: true, reachable: true, url: "https://shelf.example:8443" } as PcConnectionStatus;
const url = "https://www.pixiv.net/novel/show.php?id=42";
const request = { requestId: "r", source: "pixiv", sourceId: "42", status: "accepted", reason: null, title: null, createdAt: 1, updatedAt: 1 };
const delivery = (patch: object = {}) => ({ accepted: 0, refused: [], waiting: 0, message: null, ...patch });
const list = (patch: object = {}) => ({ allowed: true, items: [], waiting: [], refused: [], ...patch });
let answers: Record<string, () => Promise<unknown>>;

function show(shared: string | null = null) {
  const onSent = vi.fn();
  const onOpenDetail = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (text: string | null, at = 1): SavesPageState => ({ name: "saves", shared: text === null ? null : { text, at } });
  const ui = (state: SavesPageState) => <QueryClientProvider client={client}><SaveRequestsPage page={state} status={status} onSent={onSent} onOpenDetail={onOpenDetail} /></QueryClientProvider>;
  const view = render(ui(page(shared)));
  return { onSent, onOpenDetail, share: (text: string, at: number) => view.rerender(ui(page(text, at))) };
}
const field = () => screen.getByLabelText<HTMLTextAreaElement>("作品の URL");
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const sent = () => api.invoke.mock.calls.filter(([command]) => command === "pc_request_saves");

beforeEach(() => {
  vi.resetAllMocks();
  api.shelf = { libraryId: "shelf" };
  api.lookupPcWork.mockRejectedValue(new Error("無い"));
  answers = { pc_save_requests: () => Promise.resolve(list()), pc_request_saves: () => Promise.resolve(delivery({ accepted: 1 })) };
  api.invoke.mockImplementation((command: string) => answers[command]());
});
afterEach(cleanup);

it("共有の文から、保存を頼める作品の URL だけを読む", () => {
  const pixiv = { source: "pixiv", sourceId: "42" };
  expect(saveTargetFrom(`題名 | 作者 #pixiv ${url}`)).toEqual(pixiv);
  expect(saveTargetFrom(`「${url}」を読んだ`)).toEqual(pixiv);
  expect(saveTargetFrom(`(${url}).`)).toEqual(pixiv);
  expect(saveTargetFrom("pixiv://novels/42")).toEqual(pixiv);
  expect(saveTargetFrom("https://name.fanbox.cc/posts/7?from=share")).toEqual({ source: "fanbox", sourceId: "7" });
  expect(saveTargetFrom(`${url} ${url}`)).toEqual(pixiv);
  expect(saveTargetFrom(`${url} https://name.fanbox.cc/posts/7`)).toBe("several");
  for (const text of ["", "42", "https://www.pixiv.net/artworks/42", "http://www.pixiv.net/novel/show.php?id=42", "https://pixiv.net.example.org/novel/show.php?id=42"]) expect(saveTargetFrom(text)).toBeNull();
});

it("頼み直せるのは、結果が変わりうるときだけ", () => {
  expect(saveState({ status: "saved", reason: null })).toMatchObject({ label: "保存済み", retry: false, open: true });
  expect(saveState({ status: "saved", reason: "incomplete" })).toMatchObject({ retry: true, open: true });
  expect(saveState({ status: "attention", reason: "missing" })).toMatchObject({ retry: false, open: false });
  for (const reason of ["auth_required", "restricted", "source_busy", "failed"]) expect(saveState({ status: "attention", reason }).retry).toBe(true);
  expect(saveState({ status: "saving", reason: null }).active).toBe(true);
});

it("共有で開いても、対象と保存先を出して押すまで送らない", { timeout: 15_000 }, async () => {
  const view = show(`題名 ${url}`);
  expect(screen.getByText("pixiv の小説 42")).toBeTruthy();
  expect(screen.getByText("shelf.example:8443")).toBeTruthy();
  await waitFor(() => expect(button("保存を頼む").disabled).toBe(false), { timeout: 5_000 });
  expect(sent()).toHaveLength(0);
  answers.pc_save_requests = () => Promise.resolve(list({ items: [request] }));
  await act(async () => { fireEvent.click(button("保存を頼む")); });
  expect(sent()).toEqual([["pc_request_saves", { library: { libraryId: "shelf" }, works: [{ source: "pixiv", sourceId: "42", title: null }] }]]);
  expect(view.onSent).toHaveBeenCalledOnce();
  expect(field().value).toBe("");
  expect(await screen.findByText("受付済み")).toBeTruthy();
});

it("開いている間に別の作品が共有されたら、入力欄を入れ替える", () => {
  const view = show(url);
  view.share("https://name.fanbox.cc/posts/7", 2);
  expect(screen.getByText("FANBOX の投稿 7")).toBeTruthy();
  fireEvent.change(field(), { target: { value: "" } });
  view.share("https://name.fanbox.cc/posts/7", 3);
  expect(field().value).toBe("https://name.fanbox.cc/posts/7");
});

it("返事が無い依頼は送り直し待ちに出し、断られた依頼は理由を出す", { timeout: 15_000 }, async () => {
  show(url);
  await waitFor(() => expect(button("保存を頼む").disabled).toBe(false));
  answers.pc_request_saves = () => Promise.resolve(delivery({ waiting: 1, message: "返事なし" }));
  answers.pc_save_requests = () => Promise.resolve(list({ waiting: [{ requestId: "r", source: "pixiv", sourceId: "42" }] }));
  await act(async () => { fireEvent.click(button("保存を頼む")); });
  expect(await screen.findByText("送り直し待ち")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toBe("返事なし");
  expect(field().value).toBe("");
  // 送り直しが届いたら、知らせも消える。
  answers.pc_save_requests = () => Promise.resolve(list({ items: [request] }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull(), { timeout: 6_000 });
  cleanup();
  answers.pc_save_requests = () => Promise.resolve(list({ refused: [{ source: "pixiv", sourceId: "42", message: "断り" }] }));
  show();
  expect((await screen.findByRole("alert")).textContent).toBe("pixiv の小説 42：断り");
});

it("断られたときは、直して頼めるように入力を残す", async () => {
  const view = show(url);
  await waitFor(() => expect(button("保存を頼む").disabled).toBe(false));
  answers.pc_request_saves = () => Promise.resolve(delivery({ refused: [{ source: "pixiv", sourceId: "42", message: "多すぎます" }] }));
  await act(async () => { fireEvent.click(button("保存を頼む")); });
  expect(screen.getByRole("alert").textContent).toBe("多すぎます");
  expect(field().value).toBe(url);
  expect(view.onSent).not.toHaveBeenCalled();
});

it("保存できた作品を本棚から開き、要対応の作品は頼み直せる", async () => {
  const work = { id: "w", title: "題" };
  answers.pc_save_requests = () => Promise.resolve(list({ items: [
    { ...request, status: "saved", title: "雨のあと" },
    { ...request, requestId: "s", sourceId: "43", status: "attention", reason: "source_busy" },
  ] }));
  const view = show();
  expect(await screen.findByText("雨のあと")).toBeTruthy();
  api.lookupPcWork.mockResolvedValue(work);
  await act(async () => { fireEvent.click(button("作品を開く")); });
  expect(view.onOpenDetail).toHaveBeenCalledWith(work);
  await act(async () => { fireEvent.click(button("頼み直す")); });
  expect(sent()[0][1]).toMatchObject({ works: [{ source: "pixiv", sourceId: "43" }] });
  expect(view.onSent).not.toHaveBeenCalled();
});

it("許可の無い端末と、つながっていないときは入力欄を出さない", async () => {
  answers.pc_save_requests = () => Promise.resolve(list({ allowed: false }));
  show(url);
  expect(await screen.findByText(/まだ頼めません/)).toBeTruthy();
  expect(screen.queryByLabelText("作品の URL")).toBeNull();
  cleanup();
  api.shelf = null;
  show(url);
  expect(screen.getByText(/つながっているときに頼めます/)).toBeTruthy();
});

it("受け付けたときだけ早めに知らせを聞き、画面で見た結果は知らせ済みにする", async () => {
  const bridge = { soon: vi.fn(), seen: vi.fn() };
  window.piepAndroidNotices = bridge as unknown as typeof window.piepAndroidNotices;
  try {
    await requestSaves({} as never, [{ source: "pixiv", sourceId: "42" }]);
    expect(bridge.soon).toHaveBeenCalledOnce();
    answers.pc_request_saves = () => Promise.resolve(delivery({ waiting: 1 }));
    await requestSaves({} as never, [{ source: "pixiv", sourceId: "42" }]);
    expect(bridge.soon).toHaveBeenCalledOnce();
    // 終わっていない依頼の時刻は使わない。
    answers.pc_save_requests = () => Promise.resolve(list({ items: [{ ...request, updatedAt: 9 }, { ...request, sourceId: "43", status: "attention", reason: "missing", updatedAt: 5 }] }));
    show();
    await waitFor(() => expect(bridge.seen).toHaveBeenCalledExactlyOnceWith("saves", 5));
  } finally {
    delete window.piepAndroidNotices;
  }
});
