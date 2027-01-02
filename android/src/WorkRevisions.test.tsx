import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PcMetadata, PcWork } from "./pcApi";
import { WorkRevisions } from "./WorkRevisions";

const api = vi.hoisted(() => ({ invoke: vi.fn(), push: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: api.invoke, isTauri: () => true, convertFileSrc: (path: string) => path }));
vi.mock("./appHistory", () => ({ useAppNavigation: () => ({ push: api.push }) }));
vi.mock("./shelf", async (original) => ({ ...await original<typeof import("./shelf")>(), connectedShelf: () => ({ libraryId: "shelf" }), connectedShelfKey: () => "shelf" }));

const versions: PcMetadata["versions"] = [1, 2, 3].map((version) => ({ snapshotId: `s${version}`, version, textLength: 5, savedAt: "2026-01-01T00:00:00Z" }));
const metadata = (title: string) => ({ title, caption: null, author: null, series: null, bodyStructure: null, tags: ["海"], publishedAt: null, updatedAt: null, assetsKnown: true, assets: [] });
const texts: Record<string, string | null> = { s1: null, s2: "朝の海を見た。", s3: "夜の海を見た。" };
const close = vi.fn();
const show = (edited = false) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><WorkRevisions work={{ id: "w", edited } as PcWork} versions={versions} onClose={close} /></QueryClientProvider>);
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });

beforeEach(() => {
  api.push.mockReset();
  Element.prototype.scrollIntoView = vi.fn();
  api.invoke.mockReset().mockImplementation(async (_: string, args: { snapshot: string }) => ({ text: texts[args.snapshot], metadata: metadata(args.snapshot === "s3" ? "新しい題" : "古い題") }));
});
afterEach(cleanup);

it("最新の版には読むを出さず、編集版を読んでいる作品では最新の原文も開ける", async () => {
  show();
  expect(screen.queryByRole("button", { name: "第3版を読む" })).toBeNull();
  expect(screen.queryByRole("button", { name: "第1版の変更" })).toBeNull();
  cleanup();
  show(true);
  await press("第3版を読む");
  expect(close).toHaveBeenCalled();
  expect(api.push).toHaveBeenCalledWith({ reader: { kind: "online", work: { id: "w", edited: true }, version: 3 } });
});

it("一つ前の版と本文・題を比べ、変更を順にたどれる", async () => {
  show();
  await press("第3版の変更");
  const sheet = await screen.findByRole("dialog", { name: "第2版から第3版への変更" });
  const body = await within(sheet).findByRole("region", { name: "本文の変更" });
  expect(body.querySelector("del.revision-part")?.textContent).toBe("朝");
  expect(body.querySelector("ins.revision-part")?.textContent).toBe("夜");
  expect(within(sheet).getByRole("region", { name: "タイトルの変更" })).toBeTruthy();
  expect(within(sheet).getByText("変更 1か所")).toBeTruthy();
  await press("次の変更");
  expect(within(sheet).getByText("1 / 1")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "次の変更" }).disabled).toBe(true);
});

it("本文の無い版は、変更が無いとは言わない。読めなければ再試行を出す", async () => {
  show();
  await press("第2版の変更");
  expect(await screen.findByText(/一方の版に本文が保存されていない/)).toBeTruthy();
  await press("閉じる");
  expect(screen.getByRole("dialog", { name: "変更の履歴" })).toBeTruthy();
  api.invoke.mockRejectedValue({ message: "接続できません" });
  await press("第3版の変更");
  await screen.findByRole("button", { name: "再試行" });
  await press("再試行");
  expect((await screen.findByRole("alert")).textContent).toContain("接続できません");
});
