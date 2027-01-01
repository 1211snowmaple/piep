import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { lazy, Suspense, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { AppRouter, matchPath, useAppNavigate, useAppRouter } from "@/app/router";
import { registerUnsavedGuard } from "@/lib/unsavedGuard";

describe("matchPath", () => {
  it("extracts and decodes required parameters", () => {
    expect(matchPath("/people/:source/:sourceKey", "/people/pixiv/%E9%9D%92%E8%91%89")).toEqual({ source: "pixiv", sourceKey: "青葉" });
  });

  it("supports an optional trailing parameter", () => {
    expect(matchPath("/save/:source?", "/save")).toEqual({});
    expect(matchPath("/save/:source?", "/save/fanbox")).toEqual({ source: "fanbox" });
  });

  it("rejects partial and extra paths", () => {
    expect(matchPath("/works/:workId", "/works")).toBeNull();
    expect(matchPath("/works/:workId", "/works/1/edit")).toBeNull();
  });

  it("rejects malformed encoded parameters without throwing", () => {
    expect(matchPath("/people/:source/:sourceKey", "/people/pixiv/%E0%A4%A")).toBeNull();
  });
});

describe("AppRouter", () => {
  it("navigates with a hash and keeps query parameters", () => {
    window.location.hash = "#/";
    const wrapper = ({ children }: { children: ReactNode }) => <AppRouter>{children}</AppRouter>;
    const { result } = renderHook(() => useAppRouter(), { wrapper });
    act(() => result.current.navigate("/library?q=%E5%89%B5%E4%BD%9C"));
    expect(window.location.hash).toBe("#/library?q=%E5%89%B5%E4%BD%9C");
  });

  it("does not leave guarded work until the user confirms", async () => {
    window.location.hash = "#/editor/101";
    const confirmNavigation = vi.fn().mockResolvedValue(false);
    const unregister = registerUnsavedGuard(() => true);
    const wrapper = ({ children }: { children: ReactNode }) => <AppRouter confirmNavigation={confirmNavigation}>{children}</AppRouter>;
    const { result } = renderHook(() => useAppRouter(), { wrapper });
    await act(async () => { result.current.navigate("/library"); });
    expect(confirmNavigation).toHaveBeenCalledOnce();
    expect(window.location.hash).toBe("#/editor/101");
    unregister();
  });

  it("continues guarded navigation after confirmation", async () => {
    window.location.hash = "#/editor/101";
    const unregister = registerUnsavedGuard(() => true);
    const wrapper = ({ children }: { children: ReactNode }) => <AppRouter confirmNavigation={() => Promise.resolve(true)}>{children}</AppRouter>;
    const { result } = renderHook(() => useAppRouter(), { wrapper });
    await act(async () => { result.current.navigate("/library"); });
    expect(window.location.hash).toBe("#/library");
    unregister();
  });

  it("keeps the painted route visible while the next route bundle loads", async () => {
    window.location.hash = "#/";
    let reveal!: () => void;
    const LazyPage = lazy(() => new Promise<{ default: () => ReactNode }>((resolve) => {
      reveal = () => resolve({ default: () => <div>next-screen</div> });
    }));
    function RouteProbe() {
      const { pathname, navigate } = useAppRouter();
      return (
        <>
          <button type="button" onClick={() => navigate("/next")}>next</button>
          {pathname === "/" ? <div>current-screen</div> : <LazyPage />}
        </>
      );
    }
    render(
      <AppRouter>
        <Suspense fallback={<div>route-fallback</div>}><RouteProbe /></Suspense>
      </AppRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "next" }));
    expect(screen.getByText("current-screen")).toBeInTheDocument();
    expect(screen.queryByText("route-fallback")).toBeNull();
    await act(async () => reveal());
    expect(await screen.findByText("next-screen")).toBeInTheDocument();
  });

  it("rolls a browser back navigation forward again when guarded work is kept", async () => {
    window.location.hash = "#/library";
    window.history.replaceState(null, "", window.location.href);
    const confirmNavigation = vi.fn().mockResolvedValue(false);
    const wrapper = ({ children }: { children: ReactNode }) => <AppRouter confirmNavigation={confirmNavigation}>{children}</AppRouter>;
    const { result } = renderHook(() => useAppRouter(), { wrapper });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    act(() => result.current.navigate("/editor/101"));
    await waitFor(() => expect(result.current.pathname).toBe("/editor/101"));
    const unregister = registerUnsavedGuard(() => true);

    act(() => window.history.back());

    await waitFor(() => expect(confirmNavigation).toHaveBeenCalledOnce());
    await waitFor(() => expect(window.location.hash).toBe("#/editor/101"));
    expect(result.current.pathname).toBe("/editor/101");

    // 取りやめても、行こうとした履歴の項目は上書きしてはならない。
    // guard がなくなれば、戻る操作で同じライブラリの項目に普通に着く。
    unregister();
    act(() => window.history.back());
    await waitFor(() => expect(window.location.hash).toBe("#/library"));
  });

  it("keeps guarded work painted when the user goes back again while being asked", async () => {
    window.location.hash = "#/library";
    window.history.replaceState(null, "", window.location.href);
    let answer: (discard: boolean) => void = () => undefined;
    const confirmNavigation = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const wrapper = ({ children }: { children: ReactNode }) => <AppRouter confirmNavigation={confirmNavigation}>{children}</AppRouter>;
    const { result } = renderHook(() => useAppRouter(), { wrapper });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    act(() => result.current.navigate("/works/101"));
    act(() => result.current.navigate("/editor/101"));
    await waitFor(() => expect(result.current.pathname).toBe("/editor/101"));
    const unregister = registerUnsavedGuard(() => true);
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });

    act(() => window.history.back());
    await settle();
    act(() => window.history.back());
    await settle();
    expect(result.current.pathname).toBe("/editor/101");
    expect(window.location.hash).toBe("#/editor/101");
    expect(confirmNavigation).toHaveBeenCalledOnce();
    await act(async () => { answer(false); });
    await settle();
    expect(result.current.pathname).toBe("/editor/101");

    // アプリ内の移動を確かめている間の「戻る」も同じ。
    act(() => result.current.navigate("/settings"));
    act(() => window.history.back());
    await settle();
    expect(result.current.pathname).toBe("/editor/101");
    await act(async () => { answer(true); });
    await waitFor(() => expect(result.current.pathname).toBe("/settings"));
    unregister();
  });

  it("replays a confirmed browser back without reversing the physical stack", async () => {
    window.location.hash = "#/library";
    window.history.replaceState(null, "", window.location.href);
    const confirmNavigation = vi.fn().mockResolvedValue(true);
    const wrapper = ({ children }: { children: ReactNode }) => <AppRouter confirmNavigation={confirmNavigation}>{children}</AppRouter>;
    const { result } = renderHook(() => useAppRouter(), { wrapper });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    act(() => result.current.navigate("/editor/101"));
    await waitFor(() => expect(result.current.pathname).toBe("/editor/101"));
    const unregister = registerUnsavedGuard(() => true);

    act(() => window.history.back());
    await waitFor(() => expect(confirmNavigation).toHaveBeenCalledOnce());
    await waitFor(() => expect(result.current.pathname).toBe("/library"));

    // 確定した後も、編集画面の項目はライブラリの項目の手前に残る。
    unregister();
    act(() => window.history.forward());
    await waitFor(() => expect(result.current.pathname).toBe("/editor/101"));
  });

  it("does not confirm a numeric navigation twice after it was authorized", async () => {
    window.location.hash = "#/library";
    window.history.replaceState(null, "", window.location.href);
    const confirmNavigation = vi.fn().mockResolvedValue(true);
    const wrapper = ({ children }: { children: ReactNode }) => <AppRouter confirmNavigation={confirmNavigation}>{children}</AppRouter>;
    const { result } = renderHook(() => useAppRouter(), { wrapper });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    act(() => result.current.navigate("/editor/101"));
    await waitFor(() => expect(result.current.pathname).toBe("/editor/101"));
    const unregister = registerUnsavedGuard(() => true);

    const go = vi.spyOn(window.history, "go").mockImplementation((delta) => {
      if (delta !== -1) return;
      const backHref = window.location.href.replace("#/editor/101", "#/library");
      window.history.replaceState({ piepHistoryIndex: 0 }, "", backHref);
      window.dispatchEvent(new PopStateEvent("popstate", { state: { piepHistoryIndex: 0 } }));
    });
    act(() => result.current.navigate(-1));

    await waitFor(() => expect(result.current.pathname).toBe("/library"));
    expect(confirmNavigation).toHaveBeenCalledOnce();
    go.mockRestore();
    unregister();
  });
});

describe("navigation type", () => {
  function Probe() {
    const { navigationId, navigationScroll, navigationType, pathname } = useAppRouter();
    const navigate = useAppNavigate();
    return (
      <div>
        <span data-testid="type">{navigationType}</span>
        <span data-testid="scroll-policy">{navigationScroll}</span>
        <span data-testid="navigation-id">{navigationId}</span>
        <span data-testid="path">{pathname}</span>
        <button type="button" onClick={() => navigate("/library")}>push</button>
        <button type="button" onClick={() => navigate("/library?tab=people", { replace: true })}>replace</button>
        <button type="button" onClick={() => navigate("/library?favorite=1", { scroll: "top" })}>new listing</button>
        <button type="button" onClick={() => navigate("/library", { scroll: "top" })}>active listing</button>
      </div>
    );
  }

  it("tells a new destination from a rewritten query string and from going back", async () => {
    window.location.hash = "#/";
    render(<AppRouter><Probe /></AppRouter>);
    // jsdom は上の代入の hashchange を mount の後に届ける。測る前に届かせておかないと、
    // 最初のクリックの途中に割り込む。
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // スクロールの扱いはこれに依存する。先頭から始めるのは push だけ、位置を戻すのは
    // pop だけで、replace はページをまったく動かしてはならない。
    fireEvent.click(screen.getByRole("button", { name: "push" }));
    await waitFor(() => expect(screen.getByTestId("path")).toHaveTextContent("/library"));
    expect(screen.getByTestId("type")).toHaveTextContent("push");
    expect(screen.getByTestId("scroll-policy")).toHaveTextContent("auto");

    fireEvent.click(screen.getByRole("button", { name: "replace" }));
    await waitFor(() => expect(screen.getByTestId("type")).toHaveTextContent("replace"));

    fireEvent.click(screen.getByRole("button", { name: "new listing" }));
    await waitFor(() => expect(screen.getByTestId("type")).toHaveTextContent("push"));
    expect(screen.getByTestId("scroll-policy")).toHaveTextContent("top");

    // アプリが起こしていない hash の変化は、利用者の戻る・進む操作。
    window.location.hash = "#/";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await waitFor(() => expect(screen.getByTestId("type")).toHaveTextContent("pop"));
    expect(screen.getByTestId("scroll-policy")).toHaveTextContent("auto");
  });

  it("emits repeated top commands without adding a duplicate history entry", async () => {
    window.location.hash = "#/library";
    render(<AppRouter><Probe /></AppRouter>);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const initialId = Number(screen.getByTestId("navigation-id").textContent);
    fireEvent.click(screen.getByRole("button", { name: "active listing" }));
    await waitFor(() => expect(Number(screen.getByTestId("navigation-id").textContent)).toBeGreaterThan(initialId));
    expect(screen.getByTestId("type")).toHaveTextContent("replace");
    expect(screen.getByTestId("scroll-policy")).toHaveTextContent("top");

    const firstId = Number(screen.getByTestId("navigation-id").textContent);
    fireEvent.click(screen.getByRole("button", { name: "active listing" }));
    await waitFor(() => expect(Number(screen.getByTestId("navigation-id").textContent)).toBeGreaterThan(firstId));
    expect(window.location.hash).toBe("#/library");
  });
});

describe("history position", () => {
  function Probe() {
    const { canGoBack, canGoForward, historyIndex, pathname, previousEntry } = useAppRouter();
    const navigate = useAppNavigate();
    return (
      <div>
        <span data-testid="index">{historyIndex}</span>
        <span data-testid="path">{pathname}</span>
        <span data-testid="back">{String(canGoBack)}</span>
        <span data-testid="forward">{String(canGoForward)}</span>
        <span data-testid="previous">{previousEntry ?? "none"}</span>
        <button type="button" onClick={() => navigate("/works/7")}>work</button>
        <button type="button" onClick={() => navigate("/reader/7")}>reader</button>
      </div>
    );
  }

  it("knows whether the history controls have anywhere to go", async () => {
    window.location.hash = "#/library";
    window.history.replaceState(null, "", window.location.href);
    render(<AppRouter><Probe /></AppRouter>);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // まだどこへも移動していないので、どちらの操作も何もしない。デスクトップのウィンドウには
    // それを示すブラウザーの操作部がない。
    expect(screen.getByTestId("back")).toHaveTextContent("false");
    expect(screen.getByTestId("forward")).toHaveTextContent("false");

    fireEvent.click(screen.getByRole("button", { name: "work" }));
    await waitFor(() => expect(screen.getByTestId("index")).toHaveTextContent("1"));
    expect(screen.getByTestId("back")).toHaveTextContent("true");
    // push すると、先にあった項目はすべて捨てられる。
    expect(screen.getByTestId("forward")).toHaveTextContent("false");
  });

  it("remembers what the previous entry was showing", async () => {
    window.location.hash = "#/library?q=%E5%89%B5%E4%BD%9C";
    window.history.replaceState(null, "", window.location.href);
    render(<AppRouter><Probe /></AppRouter>);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    fireEvent.click(screen.getByRole("button", { name: "work" }));
    await waitFor(() => expect(screen.getByTestId("previous")).toHaveTextContent("/library?q=%E5%89%B5%E4%BD%9C"));

    // 「作品へ戻る」の操作が、新しい項目を積まずに、読書のタブとスクロール位置を
    // 保っている項目へ戻れるようにするため。
    fireEvent.click(screen.getByRole("button", { name: "reader" }));
    await waitFor(() => expect(screen.getByTestId("previous")).toHaveTextContent("/works/7"));
  });

  it("handles a pop between different entries that have the same address", async () => {
    window.location.hash = "#/library";
    window.history.replaceState({ piepHistoryIndex: 0 }, "", window.location.href);
    render(<AppRouter><Probe /></AppRouter>);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    fireEvent.click(screen.getByRole("button", { name: "work" }));
    await waitFor(() => expect(screen.getByTestId("index")).toHaveTextContent("1"));

    // 経路を変える replace で、現在の項目が 1 つ前の項目と同じ URL を表示することがある。
    // href を比べるだけでは何も変わっていないように見えるが、2 回の pop は index で区別できる。
    act(() => {
      window.history.replaceState({ piepHistoryIndex: 1 }, "", window.location.href.replace("#/works/7", "#/library"));
      window.dispatchEvent(new PopStateEvent("popstate", { state: { piepHistoryIndex: 1 } }));
    });
    await waitFor(() => expect(screen.getByTestId("path")).toHaveTextContent("/library"));

    act(() => {
      window.history.replaceState({ piepHistoryIndex: 0 }, "", window.location.href);
      window.dispatchEvent(new PopStateEvent("popstate", { state: { piepHistoryIndex: 0 } }));
    });
    await waitFor(() => expect(screen.getByTestId("index")).toHaveTextContent("0"));
  });

});
