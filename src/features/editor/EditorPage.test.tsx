import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppRouter } from "@/app/router";
import { getDemoEditor } from "@/mocks/demoData";
import type { WorkEditRevision } from "@/types/library";
import EditorPage from "./EditorPage";
import { isSafeDocumentLink } from "./editorModel";

const dbApi = vi.hoisted(() => ({
  getEditorDocument: vi.fn(),
  saveWorkDraft: vi.fn(),
  activateWorkEdit: vi.fn(),
}));

vi.mock("@/services/dbApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/dbApi")>()),
  isTauriRuntime: () => true,
}));
vi.mock("@/services/shelfApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/shelfApi")>()),
  shelfRouteWorkId: (id: string) => id,
}));
vi.mock("@/features/editor/editorSource", async (importOriginal) => {
  const { editorTestSource } = await import("@/features/editor/editorTestSource");
  return {
    ...(await importOriginal<typeof import("@/features/editor/editorSource")>()),
    shelfEditorSource: (id: string) => editorTestSource(Number(id), dbApi),
  };
});

const revision: WorkEditRevision = { id: 8, workId: 101, baseVersion: 3, status: "draft", title: null, contentHash: null, createdAt: "2026-08-12T00:00:00Z", updatedAt: "2026-08-12T00:00:00Z" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function renderEditor() {
  window.location.hash = "#/editor/101";
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><QueryClientProvider client={client}><ModalsProvider><AppRouter><EditorPage /></AppRouter></ModalsProvider></QueryClientProvider></MantineProvider>);
  return client;
}

describe("EditorPage", () => {
  beforeEach(() => {
    dbApi.getEditorDocument.mockResolvedValue(getDemoEditor("101"));
    dbApi.saveWorkDraft.mockResolvedValue(revision);
    dbApi.activateWorkEdit.mockResolvedValue({ ...revision, status: "active" });
  });

  it("accepts only http(s) document links", () => {
    expect(isSafeDocumentLink("https://example.com/story")).toBe(true);
    expect(isSafeDocumentLink("http://localhost/story")).toBe(true);
    expect(isSafeDocumentLink("javascript:alert(1)")).toBe(false);
    expect(isSafeDocumentLink("file:///C:/secret.txt")).toBe(false);
    expect(isSafeDocumentLink("not a url")).toBe(false);
  });

  it("keeps a stable hook order when the document finishes loading", async () => {
    renderEditor();
    const heading = await screen.findByLabelText("見出し 1");
    fireEvent.change(heading, { target: { value: "変更した見出し" } });
    expect(screen.getByText("未保存")).toBeInTheDocument();
  });

  it.each(["下書きを保存", "反映"])("keeps newer edits dirty when %s finishes", async (action) => {
    const pending = deferred<WorkEditRevision>();
    dbApi.saveWorkDraft.mockReturnValueOnce(pending.promise);
    renderEditor();
    const heading = await screen.findByLabelText("見出し 1");
    fireEvent.change(heading, { target: { value: "保存対象の見出し" } });
    fireEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(dbApi.saveWorkDraft).toHaveBeenCalledOnce());

    fireEvent.change(heading, { target: { value: "保存開始後の見出し" } });
    await act(async () => { pending.resolve(revision); });
    if (action === "反映") await waitFor(() => expect(dbApi.activateWorkEdit).toHaveBeenCalledOnce());

    await waitFor(() => expect(screen.getByText("未保存")).toBeInTheDocument());
    expect(heading).toHaveValue("保存開始後の見出し");
  });

  it("反映 waits for a change, so an untouched work does not become an identical edit", async () => {
    renderEditor();
    const heading = await screen.findByLabelText("見出し 1");
    expect(screen.getByRole("button", { name: "反映" })).toBeDisabled();
    expect(screen.getByText("取り込んだ本文")).toBeInTheDocument();
    fireEvent.change(heading, { target: { value: "直した見出し" } });
    expect(screen.getByRole("button", { name: "反映" })).toBeEnabled();
  });

  it("names an unpublished draft so a saved draft is not mistaken for the reading text", async () => {
    dbApi.getEditorDocument.mockResolvedValue({ ...getDemoEditor("101"), draftRevision: revision });
    renderEditor();
    expect(await screen.findByText("下書き・未反映")).toBeInTheDocument();
    // 下書きがあれば、変更なしでもそれを反映できる。
    expect(screen.getByRole("button", { name: "反映" })).toBeEnabled();
  });

  // 反映のあとに古くする問い合わせは読み書き先（棚なら棚全体）が決める。ここでは画面の印だけを見る。
  it("clears an unchanged published snapshot", async () => {
    renderEditor();
    const heading = await screen.findByLabelText("見出し 1");
    fireEvent.change(heading, { target: { value: "公開する見出し" } });
    fireEvent.click(screen.getByRole("button", { name: "反映" }));

    await waitFor(() => expect(dbApi.activateWorkEdit).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByText("未保存")).toBeNull());
  });

  it.each(["下書きを保存", "反映"])("keeps a newer title dirty when %s finishes", async (action) => {
    const pending = deferred<WorkEditRevision>();
    dbApi.saveWorkDraft.mockReturnValueOnce(pending.promise);
    renderEditor();
    const title = await screen.findByLabelText("この作品のタイトル");
    fireEvent.change(title, { target: { value: "保存するタイトル" } });
    fireEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(dbApi.saveWorkDraft).toHaveBeenCalledOnce());

    fireEvent.change(title, { target: { value: "保存開始後のタイトル" } });
    await act(async () => pending.resolve(revision));
    if (action === "反映") await waitFor(() => expect(dbApi.activateWorkEdit).toHaveBeenCalledOnce());

    expect(title).toHaveValue("保存開始後のタイトル");
    expect(screen.getByText("未保存")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "下書きを保存" }));
    await waitFor(() => expect(dbApi.saveWorkDraft).toHaveBeenLastCalledWith(
      101, expect.any(Number), "保存開始後のタイトル", expect.any(Array),
    ));
  });
});
