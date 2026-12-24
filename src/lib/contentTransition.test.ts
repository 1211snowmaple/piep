import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelContentTransition, transitionContent } from "@/lib/contentTransition";

interface FakeTransition {
  skipped: number;
  finish: () => void;
}

/**
 * jsdom には view transition がないので、名前付けを観察できる代役を置く。
 *
 * `stall` は描画が止まったウィンドウ。本物の transition は update callback に達するのに
 * フレームが必要で、一度も描かないウィンドウは自力でそこに着かない。
 */
function installViewTransitions(options: { stall?: boolean } = {}) {
  const transitions: FakeTransition[] = [];
  const start = (callback: () => void | Promise<void>) => {
    let settle = () => undefined as void;
    const finished = new Promise<void>((resolve) => { settle = () => resolve(); });
    let called = false;
    const run = () => called ? Promise.resolve() : (called = true, Promise.resolve(callback()));
    const entry: FakeTransition = { skipped: 0, finish: settle };
    transitions.push(entry);
    return {
      ready: Promise.resolve(),
      // ブラウザーは古いフレームを取り込んだ後、1 フレーム遅れて callback を走らせる。
      updateCallbackDone: options.stall ? new Promise<void>(() => undefined) : Promise.resolve().then(run),
      finished,
      // transition を飛ばしても callback は走るので、それが運ぶ変化はアニメーションと
      // 一緒に失われない。
      skipTransition: () => { entry.skipped += 1; void run(); },
    };
  };
  Object.defineProperty(document, "startViewTransition", { configurable: true, writable: true, value: start });
  return transitions;
}

/** update callback と、その 2 つの await を終わらせる。 */
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

function region(className = "region") {
  const element = document.createElement("div");
  element.className = className;
  document.body.append(element);
  return element;
}

afterEach(() => {
  cancelContentTransition();
  document.body.innerHTML = "";
  Reflect.deleteProperty(document, "startViewTransition");
});

describe("content transitions", () => {
  it("applies the change straight away where the browser has none", () => {
    const update = vi.fn();
    const content = region();
    transitionContent(update, { content: () => content });
    expect(update).toHaveBeenCalledOnce();
    expect(document.documentElement.dataset.contentTransition).toBeUndefined();
  });

  it("applies the change straight away when motion is turned down", () => {
    installViewTransitions();
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({ ...original(query), matches: query.includes("reduce") })) as typeof window.matchMedia;
    try {
      const update = vi.fn();
      const content = region();
      transitionContent(update, { content: () => content });
      expect(update).toHaveBeenCalledOnce();
      expect(document.documentElement.dataset.contentTransition).toBeUndefined();
    } finally {
      window.matchMedia = original;
    }
  });

  it("does nothing but the update when there is no region to animate", () => {
    const transitions = installViewTransitions();
    const update = vi.fn();
    transitionContent(update, { content: () => null });
    expect(update).toHaveBeenCalledOnce();
    expect(transitions).toHaveLength(0);
  });

  it("hands the one name from the outgoing region to its replacement", async () => {
    const transitions = installViewTransitions();
    const before = region("before");
    const after = region("after");
    let current = before;

    transitionContent(() => { current = after; }, { content: () => current });
    expect(before.style.viewTransitionName).toBe("piep-content");
    expect(document.documentElement.dataset.contentTransition).toBe("");

    await settle();
    // 2 つの要素が同時に同じ名前を持ってはならない。持つとブラウザーが transition
    // 全体を捨てる。
    expect(before.style.viewTransitionName).toBe("");
    expect(after.style.viewTransitionName).toBe("piep-content");

    transitions[0].finish();
    await settle();
    expect(after.style.viewTransitionName).toBe("");
    expect(document.documentElement.dataset.contentTransition).toBeUndefined();
  });

  it("names the region and nothing inside it", () => {
    installViewTransitions();
    const content = region();
    // カードにも名前を付けると、無関係な作品どうしが対になり、文字が落ち着いた後も
    // 完成した画面が数 px じわじわ動いた。
    const cards = Array.from({ length: 3 }, () => {
      const element = document.createElement("div");
      element.className = "work-card";
      content.append(element);
      return element;
    });

    transitionContent(() => undefined, { content: () => content });

    expect(content.style.viewTransitionName).toBe("piep-content");
    expect(cards.map((item) => item.style.viewTransitionName)).toEqual(["", "", ""]);
  });

  it("keeps the change and drops only the animation when a newer press cuts in", async () => {
    const transitions = installViewTransitions();
    const content = region();
    const update = vi.fn();

    transitionContent(update, { content: () => content });
    expect(content.style.viewTransitionName).toBe("piep-content");

    cancelContentTransition();
    expect(transitions[0].skipped).toBe(1);
    expect(update).toHaveBeenCalledOnce();
    expect(content.style.viewTransitionName).toBe("");
    expect(document.documentElement.dataset.contentTransition).toBeUndefined();

    // 取り消した callback の残りは、もう何にも名前を付けてはならない。
    await settle();
    expect(content.style.viewTransitionName).toBe("");
  });

  it("starts one transition at a time", () => {
    const transitions = installViewTransitions();
    const content = region();
    transitionContent(() => undefined, { content: () => content });
    transitionContent(() => undefined, { content: () => content });
    expect(transitions).toHaveLength(2);
    expect(transitions[0].skipped).toBe(1);
    expect(transitions[1].skipped).toBe(0);
  });

  it("gives up on an animation a window too idle to paint would never finish", async () => {
    vi.useFakeTimers();
    try {
      const transitions = installViewTransitions({ stall: true });
      const content = region();
      const update = vi.fn();

      transitionContent(update, { content: () => content });
      await vi.advanceTimersByTimeAsync(300);
      expect(update).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(400);
      expect(transitions[0].skipped).toBe(1);
      expect(update).toHaveBeenCalledOnce();

      transitions[0].finish();
      await vi.advanceTimersByTimeAsync(200);
      expect(content.style.viewTransitionName).toBe("");
      expect(document.documentElement.dataset.contentTransition).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
