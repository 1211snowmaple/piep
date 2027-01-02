import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { AppRouter } from "@/app/router";
import { demoFileContent, demoFileKinds, demoFiles, demoPreview, demoTemplates } from "./templateStudioDemo";
import TemplateStudioPage from "./TemplateStudioPage";

const epubApi = vi.hoisted(() => ({
  listEpubTemplates: vi.fn(),
  getTemplateFiles: vi.fn(),
  listTemplateFileKinds: vi.fn(),
  previewEpubTemplate: vi.fn(),
  readTemplateFile: vi.fn(),
  saveTemplateFile: vi.fn(),
  saveTemplateSettings: vi.fn(),
}));

vi.mock("@/services/dbApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/dbApi")>()),
  isTauriRuntime: () => true,
}));

vi.mock("@/services/epubApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/epubApi")>()),
  listEpubTemplates: epubApi.listEpubTemplates,
  getTemplateFiles: epubApi.getTemplateFiles,
  listTemplateFileKinds: epubApi.listTemplateFileKinds,
  previewEpubTemplate: epubApi.previewEpubTemplate,
  readTemplateFile: epubApi.readTemplateFile,
  saveTemplateFile: epubApi.saveTemplateFile,
  saveTemplateSettings: epubApi.saveTemplateSettings,
}));

describe("TemplateStudioPage unsaved guard", () => {
  it("reports a denied clipboard write instead of claiming the expression was copied", async () => {
    epubApi.listEpubTemplates.mockResolvedValue([demoTemplates[0]]);
    epubApi.getTemplateFiles.mockResolvedValue(demoFiles);
    epubApi.listTemplateFileKinds.mockResolvedValue(demoFileKinds);
    epubApi.previewEpubTemplate.mockResolvedValue(demoPreview);
    const oldClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const show = vi.spyOn(notifications, "show");
    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      window.location.hash = "#/epub/templates";
      render(<MantineProvider><ModalsProvider><QueryClientProvider client={client}><AppRouter><TemplateStudioPage /></AppRouter></QueryClientProvider></ModalsProvider></MantineProvider>);
      fireEvent.click(await screen.findByRole("tab", { name: "差し込み項目" }));
      fireEvent.click(await screen.findByRole("button", { name: "core.nameをコピー" }));
      await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", title: "式をコピーできません", message: "clipboard denied" })));
      expect(show).not.toHaveBeenCalledWith(expect.objectContaining({ message: "{{ core.name }} をコピーしました" }));
    } finally {
      show.mockRestore();
      if (oldClipboard) Object.defineProperty(navigator, "clipboard", oldClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("blocks leaving after a structure edit until the user confirms", async () => {
    const template = { ...demoTemplates[0], name: "custom", isBuiltin: false };
    epubApi.listEpubTemplates.mockResolvedValue([template]);
    epubApi.getTemplateFiles.mockResolvedValue(demoFiles);
    epubApi.listTemplateFileKinds.mockResolvedValue(demoFileKinds);
    epubApi.previewEpubTemplate.mockResolvedValue(demoPreview);
    epubApi.readTemplateFile.mockImplementation((_name: string, filename: string) => Promise.resolve(demoFileContent(filename)));
    const confirmNavigation = vi.fn().mockResolvedValue(false);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    window.location.hash = "#/epub/templates";

    render(
      <MantineProvider>
        <ModalsProvider>
          <QueryClientProvider client={client}>
            <AppRouter confirmNavigation={confirmNavigation}><TemplateStudioPage /></AppRouter>
          </QueryClientProvider>
        </ModalsProvider>
      </MantineProvider>,
    );

    const label = await screen.findByLabelText("表示名");
    fireEvent.change(label, { target: { value: "未保存の表示名" } });
    fireEvent.click(screen.getByRole("button", { name: "EPUBキュー" }));

    await waitFor(() => expect(confirmNavigation).toHaveBeenCalledOnce());
    expect(window.location.hash).toBe("#/epub/templates");
  });

  // jsdom には無い。選択欄が、開いたときに選択中の行まで送るのに使う。
  beforeAll(() => { Element.prototype.scrollIntoView = vi.fn(); });

  /** 直せるテンプレートを一つ開く。 */
  async function openCustom(confirmNavigation?: () => Promise<boolean>) {
    const template = { ...demoTemplates[0], name: "custom", isBuiltin: false };
    epubApi.listEpubTemplates.mockResolvedValue([demoTemplates[0], template]);
    epubApi.getTemplateFiles.mockResolvedValue(demoFiles);
    epubApi.listTemplateFileKinds.mockResolvedValue(demoFileKinds);
    epubApi.previewEpubTemplate.mockReset().mockResolvedValue(demoPreview);
    epubApi.readTemplateFile.mockImplementation((_name: string, filename: string) => Promise.resolve(demoFileContent(filename)));
    epubApi.saveTemplateFile.mockReset().mockResolvedValue(undefined);
    epubApi.saveTemplateSettings.mockReset().mockImplementation(async (_name: string, settings: unknown) => settings);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    window.location.hash = "#/epub/templates";
    render(<MantineProvider><ModalsProvider><QueryClientProvider client={client}><AppRouter confirmNavigation={confirmNavigation}><TemplateStudioPage /></AppRouter></QueryClientProvider></ModalsProvider></MantineProvider>);
    await screen.findByLabelText("表示名");
  }
  const editCode = async (text: string) => {
    fireEvent.click(screen.getByRole("tab", { name: "コード" }));
    const editor = await screen.findByLabelText("style.css.j2の内容");
    fireEvent.change(editor, { target: { value: text } });
    return editor;
  };

  it("opens an editable template first and keeps every file's draft while moving between files", async () => {
    await openCustom();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    await editCode("/* 書きかけ */");
    expect(screen.getByText("未保存の変更があります")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("combobox", { name: "ファイル" }));
    fireEvent.click(await screen.findByRole("option", { name: /cover_page\.xhtml\.j2/, hidden: true }));
    const cover = await screen.findByLabelText("cover_page.xhtml.j2の内容");
    fireEvent.change(cover, { target: { value: "<p>表紙</p>" } });
    fireEvent.click(screen.getByRole("combobox", { name: "ファイル" }));
    fireEvent.click(await screen.findByRole("option", { name: /^style\.css\.j2/, hidden: true }));
    expect(await screen.findByLabelText("style.css.j2の内容")).toHaveValue("/* 書きかけ */");

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "保存" })).toBeDisabled());
    expect(epubApi.saveTemplateFile.mock.calls).toEqual([["custom", "style.css.j2", "/* 書きかけ */"], ["custom", "cover_page.xhtml.j2", "<p>表紙</p>"]]);
    expect(epubApi.saveTemplateSettings).not.toHaveBeenCalled();
  });

  it("keeps a hand-written style when the look of the same file is changed", async () => {
    await openCustom();
    await editCode("/* 手書きの指定 */");
    fireEvent.click(screen.getByRole("tab", { name: "見た目" }));
    fireEvent.click(screen.getByRole("radio", { name: "縦書き" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(epubApi.saveTemplateSettings).toHaveBeenCalledWith("custom", expect.objectContaining({ pageProgression: "rtl" })));
    const [, , style] = epubApi.saveTemplateFile.mock.calls[0] as [string, string, string];
    expect(style).toContain("/* 手書きの指定 */");
    expect(style).toContain("--piep-writing-mode: vertical-rl");
  });

  it("previews the unsaved draft and points at the file that cannot be read", async () => {
    await openCustom();
    epubApi.previewEpubTemplate.mockImplementation(async (_name: string, _work: unknown, options?: { draft?: { files: Record<string, string> } | null }) => {
      if (options?.draft?.files["style.css.j2"] === "{% bad %}") throw new Error("4行目が読めません");
      return demoPreview;
    });
    await editCode("{% bad %}");
    expect(await screen.findByText("このままでは、開けないEPUBになります")).toBeInTheDocument();
    expect(screen.getAllByText("4行目が読めません")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "変更を破棄" }));
    fireEvent.click(await within(await screen.findByRole("dialog")).findByRole("button", { name: "変更を破棄" }));
    await waitFor(() => expect(screen.queryByText("4行目が読めません")).not.toBeInTheDocument());
  });

  it("keeps the draft when saving fails", async () => {
    await openCustom();
    epubApi.saveTemplateFile.mockRejectedValue(new Error("書き込めません"));
    const editor = await editCode("/* 書きかけ */");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(epubApi.saveTemplateFile).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole("button", { name: "保存" })).toBeEnabled());
    expect(editor).toHaveValue("/* 書きかけ */");
    expect(screen.getByText("未保存の変更があります")).toBeInTheDocument();
  });

  it("asks before leaving a draft for another template", async () => {
    const confirmNavigation = vi.fn().mockResolvedValue(false);
    await openCustom(confirmNavigation);
    await editCode("/* 書きかけ */");
    fireEvent.click(within(screen.getByRole("navigation", { name: "テンプレート" })).getAllByRole("button")[1]);
    await waitFor(() => expect(confirmNavigation).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("style.css.j2の内容")).toHaveValue("/* 書きかけ */");
  });
});
