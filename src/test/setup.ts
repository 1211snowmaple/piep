import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";

// どの Node の版でも 1 つの保存領域の実装を、無条件に入れる。
//
// 以前は 2 つが混在していた。Node 26 は保存先のファイルを指定しないと使えない
// `localStorage` の仮の物を出すので、手元ではこの代用が使われ、CI の LTS では jsdom 自身の
// Storage が残っていた。後者は Proxy で `vi.spyOn` が取り付けられず、spy は黙って何も
// 記録しないので、書き込みを確かめる試験が手元で通り、CI で落ちた。素のオブジェクトなら
// どこでも同じに振る舞い、spy できる。
{
  let values = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      get length() { return values.size; },
      clear: () => { values = new Map(); },
      getItem: (key: string) => values.get(String(key)) ?? null,
      key: (index: number) => [...values.keys()][index] ?? null,
      removeItem: (key: string) => { values.delete(String(key)); },
      setItem: (key: string, value: string) => { values.set(String(key), String(value)); },
    } satisfies Storage,
  });
}

afterEach(() => cleanup());

// `findBy*` と `waitFor` の既定の待ちは 1 秒。手元の空いた PC なら足りるが、CI の実行役が
// 同じ PC で何本も走ると、画面を描くだけで 2〜3 秒かかり、表示されるべきものが出る前に
// 「見つからない」で落ちた（AUD-024）。負荷をかけた手元の実行でも同じ形で 4〜5 件落ちる。
// ここで見ているのは「出るべきものが出るか」で、速さではないので、待つ上限を広げる。
// 本当に出ない不具合は、5 秒後に同じように落ちる。
configure({ asyncUtilTimeout: 5_000 });

Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }),
});

// jsdom はスクロールをまったく実装していないので、外枠の「移動したら先頭へ戻る」effect が
// 何もしないのではなく例外を投げる。
if (!Element.prototype.scrollTo) {
  Object.defineProperty(Element.prototype, "scrollTo", { writable: true, value: () => undefined });
}

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

Object.defineProperty(globalThis, "ResizeObserver", { value: ResizeObserverMock, writable: true });

Object.defineProperty(window, "visualViewport", {
  configurable: true,
  value: {
    width: 1200,
    height: 800,
    offsetLeft: 0,
    offsetTop: 0,
    pageLeft: 0,
    pageTop: 0,
    scale: 1,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  },
});

Object.defineProperty(document, "fonts", {
  configurable: true,
  value: {
    ready: Promise.resolve(),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  },
});
