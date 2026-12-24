import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdRegionInPlace, scrollRegionIntoView, scrollViewportToTop } from "@/lib/scroll";

/**
 * jsdom は何もレイアウトしないので、形はこちらで与える。高さ 800 の表示領域が
 * いま 4000 までスクロールされ、対象の領域の上端は表示領域の上端の 600 下にある。
 */
function mountRegion() {
  const viewport = document.createElement("div");
  viewport.className = "app-main";
  const region = document.createElement("div");
  viewport.append(region);
  document.body.append(viewport);
  const scrolled: number[] = [];
  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get: () => scrolled.length ? scrolled[scrolled.length - 1] : 4000,
    set: (value: number) => { scrolled.push(value); },
  });
  viewport.scrollTo = ((options: ScrollToOptions) => { viewport.scrollTop = options.top ?? 0; }) as typeof viewport.scrollTo;
  viewport.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  region.getBoundingClientRect = () => ({ top: 600 }) as DOMRect;
  return { region, scrolled };
}

/** 下の詰め込みの基準になる表示領域の高さ。 */
const CLIENT_HEIGHT = 800;

/**
 * 同じ形に、ブラウザー自身の挙動を加える。高さの変わる文書と、いまの高さに詰められる
 * スクロール位置。タブの切り替えがページに起こすのはこれ。
 */
function mountCollapsingRegion() {
  const viewport = document.createElement("div");
  viewport.className = "app-main";
  const region = document.createElement("div");
  viewport.append(region);
  document.body.append(viewport);
  const state = { top: 4000, height: 12000 };
  const clamp = () => { state.top = Math.max(0, Math.min(state.top, state.height - CLIENT_HEIGHT)); };
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, get: () => state.height });
  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get: () => state.top,
    set: (value: number) => { state.top = value; clamp(); },
  });
  viewport.scrollTo = ((options: ScrollToOptions) => { viewport.scrollTop = options.top ?? 0; }) as typeof viewport.scrollTo;
  viewport.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  // 領域は文書の 4600 の位置にあるので、スクロールが 4000 なら、上端は mountRegion と
  // 同じく表示領域の 600 下になる。
  region.getBoundingClientRect = () => ({ top: 4600 - state.top }) as DOMRect;
  /** 領域の下のパネルを、高さの違うものに置き換える。 */
  const resizeTo = (height: number) => { state.height = height; clamp(); };
  return { region, state, resizeTo };
}

describe("moving the page in response to a press", () => {
  // 位置の保持はフレーム数ではなく時計で諦めるので、フレームとともに performance も偽物にする。
  beforeEach(() => { vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] }); });
  afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ""; });

  it("brings the top of a region under the header", () => {
    const { region, scrolled } = mountRegion();
    scrollRegionIntoView(region);
    // 4000 + 領域の上端までの 600 から、ヘッダーに重ならない余白を引く。作者の作品の次の
    // ページが着くのはここ。読み終えたプロフィールの先頭ではなく、タブの位置。
    expect(scrolled[scrolled.length - 1]).toBe(4588);
  });

  it("goes to the very top when that is what was asked for", () => {
    const { region, scrolled } = mountRegion();
    scrollViewportToTop(region);
    expect(scrolled[scrolled.length - 1]).toBe(0);
  });

  it("puts the reader back once a tab's new panel has filled out", () => {
    const { region, state, resizeTo } = mountCollapsingRegion();
    const stop = holdRegionInPlace(region);
    // 開いていたパネルは、開くほうが行を持つ前に unmount されるので、ページは一時的に
    // 高さが 1/4 になり、ブラウザーが収まるように位置を詰める。これが利用者に見える
    // 先頭への跳び。その後は読み込み中のまま、落ち着いたページより長くまったく動かない。
    // 高さだけでは区別できない。
    resizeTo(3000);
    vi.advanceTimersByTime(600);
    expect(state.top).toBe(2200);
    // 行が届き、ページがまた位置を保てる高さになると、利用者は押す前の場所に立っている。
    resizeTo(9000);
    vi.advanceTimersByTime(32);
    expect(state.top).toBe(4000);
    stop();
  });

  it("leaves a page that never collapses exactly where it was", () => {
    const { region, state } = mountCollapsingRegion();
    holdRegionInPlace(region);
    vi.advanceTimersByTime(600);
    expect(state.top).toBe(4000);
  });

  it("does not fight keyboard scrolling while focus is outside the viewport", () => {
    const { region, state, resizeTo } = mountCollapsingRegion();
    holdRegionInPlace(region);
    resizeTo(3000);
    vi.advanceTimersByTime(16);
    expect(state.top).toBe(2200);

    // 固定の「戻る」ボタンは `.app-main` の外にある。表示領域の listener にはこの PageDown が
    // 見えず、後から利用者を引き戻していた。
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown" }));
    resizeTo(9000);
    vi.advanceTimersByTime(600);
    expect(state.top).toBe(2200);
  });

  it("keeps restoring through unrelated header and keyboard interactions", () => {
    const { region, state, resizeTo } = mountCollapsingRegion();
    const headerButton = document.createElement("button");
    document.body.prepend(headerButton);
    holdRegionInPlace(region);
    resizeTo(3000);
    vi.advanceTimersByTime(16);
    expect(state.top).toBe(2200);

    // モバイルのナビゲーションを開くことや、スクロールしないキーを押すことは、
    // 本体の pane を動かす意図を示さない。
    headerButton.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    headerButton.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    resizeTo(9000);
    vi.advanceTimersByTime(32);
    expect(state.top).toBe(4000);
  });

  it("does not treat page keys in an editor as page scrolling", () => {
    const { region, state, resizeTo } = mountCollapsingRegion();
    const input = document.createElement("input");
    document.body.prepend(input);
    holdRegionInPlace(region);
    resizeTo(3000);
    vi.advanceTimersByTime(16);

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
    resizeTo(9000);
    vi.advanceTimersByTime(32);
    expect(state.top).toBe(4000);
  });

  it("does nothing when there is no region and no viewport to move", () => {
    const orphan = document.createElement("div");
    expect(() => scrollRegionIntoView(orphan)).not.toThrow();
    expect(() => scrollRegionIntoView(null)).not.toThrow();
    expect(() => scrollViewportToTop(null)).not.toThrow();
    expect(() => holdRegionInPlace(orphan)).not.toThrow();
    expect(() => holdRegionInPlace(null)).not.toThrow();
  });
});
