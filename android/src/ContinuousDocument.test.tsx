import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ContinuousDocument, type ContinuousTarget } from "./ContinuousDocument";

vi.mock("./readerDocument", () => ({ fillDocumentImages: async () => {}, coveredTop: () => 0 }));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => window.setTimeout(callback, 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("目次で移った先は、動かさなくても残し、記録から戻した位置は残さない", async () => {
  const viewport = document.createElement("div");
  const onCommit = vi.fn();
  const element = (target: ContinuousTarget | null) => <ContinuousDocument
    viewportRef={{ current: viewport }}
    load={async (page) => ({ page: { page, pageCount: 2, html: "", totalPlainTextChars: 2, sourcePageStarts: [0, 1] }, html: `<p>Page ${page}</p>`, generation: "A" })}
    imageSource={() => ""} isSnapshotChange={() => false} onSnapshotChanged={() => {}}
    start={() => ({ page: 0, restored: true, nonce: 0 })} target={target} typeKey="fixture" header={null}
    onInfo={() => {}} onPosition={() => {}} onCommit={onCommit} onLink={() => {}}
    onStartRejected={() => false} flushRef={{ current: null }}
  />;
  const view = render(element(null));
  await waitFor(() => expect(view.container.textContent).toContain("Page 0"));
  await new Promise((done) => setTimeout(done, 450));
  onCommit.mockClear();
  view.rerender(element({ page: 0, spot: (body: HTMLElement) => body.querySelector("h2"), nonce: 1 }));
  await waitFor(() => expect(onCommit).toHaveBeenCalledTimes(1));
});

it.each([false, true])("保存世代が変わった次の本文を混ぜない（世代変更=%s）", async (changed) => {
  const viewport = document.createElement("div");
  Object.defineProperty(viewport, "clientHeight", { value: 100 });
  Object.defineProperty(viewport, "clientWidth", { value: 500 });
  const onSnapshotChanged = vi.fn();
  const onInfo = vi.fn();
  const view = render(<ContinuousDocument
    viewportRef={{ current: viewport }}
    load={async (page) => ({
      page: { page, pageCount: 2, html: "", totalPlainTextChars: 2, sourcePageStarts: [0, 1] },
      html: `<p>Page ${page} from ${changed && page === 1 ? "snapshot-B" : "snapshot-A"}</p>`,
      generation: changed && page === 1 ? "snapshot-B" : "snapshot-A",
    })}
    imageSource={() => ""} isSnapshotChange={() => false} onSnapshotChanged={onSnapshotChanged}
    start={() => ({ page: 0, nonce: 0 })} target={null} typeKey="fixture" header={null}
    onInfo={onInfo} onPosition={() => {}} onCommit={() => {}} onLink={() => {}}
    onStartRejected={() => false} flushRef={{ current: null }}
  />);
  if (changed) {
    await waitFor(() => expect(onSnapshotChanged).toHaveBeenCalledTimes(1));
    expect(view.container.textContent).not.toContain("snapshot-B");
    expect(onInfo).toHaveBeenCalledTimes(1);
  } else {
    await waitFor(() => expect(view.container.textContent).toContain("Page 1 from snapshot-A"));
    expect(onSnapshotChanged).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain("Page 0 from snapshot-A");
  }
});

it("区切りの終わり近くへ戻すときは、次の区切りが入ってから合わせ直す", async () => {
  const viewport = document.createElement("div");
  Object.defineProperty(viewport, "clientHeight", { value: 100 });
  // 区切りは一つ 300px。置ける位置は、入っている区切りの分まで。
  const sections = () => viewport.querySelectorAll("section").length;
  let top = 0;
  Object.defineProperty(viewport, "scrollHeight", { get: () => sections() * 300 });
  Object.defineProperty(viewport, "scrollTop", { get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, sections() * 300 - 100)); } });
  const box = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const section = this.closest("section");
    if (!section) return new DOMRect(0, 0, 0, 100);
    return new DOMRect(0, [...viewport.querySelectorAll("section")].indexOf(section) * 300 - top, 0, 300);
  });
  render(<ContinuousDocument
    viewportRef={{ current: viewport }}
    load={async (page) => ({ page: { page, pageCount: 2, html: "", totalPlainTextChars: 2, sourcePageStarts: [0, 1] }, html: `<p>Page ${page}</p>`, generation: "A" })}
    imageSource={() => ""} isSnapshotChange={() => false} onSnapshotChanged={() => {}}
    start={() => ({ page: 0, line: { index: -1, ratio: 0, past: 280 }, restored: true, nonce: 0 })} target={null} typeKey="fixture" header={null}
    onInfo={() => {}} onPosition={() => {}} onCommit={() => {}} onLink={() => {}}
    onStartRejected={() => false} flushRef={{ current: null }}
  />, { container: viewport });
  await waitFor(() => expect(sections()).toBe(2));
  expect(top).toBe(280);
  box.mockRestore();
});
