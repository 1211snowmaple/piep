import { flushSync } from "react-dom";

interface ContentTransitionOptions {
  content: () => HTMLElement | null;
}

interface PendingTransition {
  transition?: ViewTransition;
  controller: AbortController;
  restore: (() => void)[];
  watchdog?: number;
}

let active: PendingTransition | null = null;
/** アニメーションはウィンドウが描く間しか進まず、最小化されたり隠れたウィンドウは何も
 * 描かない。操作は始まらない transition の後ろで待たされる。飛ばしても更新は走るので、
 * 変化は来ないのではなく遅れて来る。crossfade の 1/4 秒より十分長くする。 */
const STALL_LIMIT = 600;

function clear(request: PendingTransition) {
  window.clearTimeout(request.watchdog);
  request.controller.abort();
  request.restore.forEach((restore) => restore());
  request.restore = [];
  if (active === request) {
    active = null;
    delete document.documentElement.dataset.contentTransition;
  }
}

export function cancelContentTransition() {
  if (!active) return;
  const request = active;
  request.transition?.skipTransition();
  clear(request);
}

function name(element: HTMLElement, value: string, request: PendingTransition) {
  const previous = element.style.viewTransitionName;
  element.style.viewTransitionName = value;
  request.restore.push(() => { element.style.viewTransitionName = previous; });
}

/** 速いキャッシュや IPC の応答には、読み込み中の表示を置き換える時間を与える。
 * 遅い要求は、上限まで待ったら読み込みの状態を見せる。 */
function waitForContent(content: HTMLElement | null, signal: AbortSignal): Promise<void> {
  if (!content?.querySelector("[data-motion-pending]") || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      observer.disconnect();
      window.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const observer = new MutationObserver(() => {
      if (!content.querySelector("[data-motion-pending]")) finish();
    });
    const timer = window.setTimeout(finish, 120);
    observer.observe(content, { childList: true, subtree: true });
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** 変わった内容をアニメーションする。ナビゲーションと操作部は生かしたまま。 */
export function transitionContent(update: () => void, options: ContentTransitionOptions) {
  cancelContentTransition();
  const before = options.content();
  if (!before || !document.startViewTransition || document.visibilityState === "hidden"
    || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    update();
    return;
  }

  const request: PendingTransition = { controller: new AbortController(), restore: [] };
  const href = window.location.href;
  active = request;
  document.documentElement.dataset.contentTransition = "";
  // 名前を付けるのは領域だけ。中のカードも持ち越す方法は試したが、二重に誤りだった。
  // タブの間では、ある一覧の最初のカードと次の一覧の最初のカードは別の作品なので、対にすると
  // 無関係なものがつながる。また両方の一覧は同じ格子を使うので、各枠が数 px 動いて、
  // 文字がフェードし終わった「後」に着き、完成した画面が自分で位置を直すように見えた。
  name(before, "piep-content", request);
  const transition = document.startViewTransition(async () => {
    // skipTransition も callback を呼ぶ。遅延読み込みの経路が古いページを残している間でも、
    // 新しい操作・URL・ページが優先される。
    if (active !== request || window.location.href !== href || !before.isConnected) return;
    flushSync(update);
    const after = options.content();
    await waitForContent(after, request.controller.signal);
    if (active !== request) return;
    request.restore.forEach((restore) => restore());
    request.restore = [];
    if (after?.isConnected) name(after, "piep-content", request);
  });
  request.transition = transition;
  request.watchdog = window.setTimeout(() => { if (active === request) transition.skipTransition(); }, STALL_LIMIT);
  void transition.ready.catch(() => undefined);
  void transition.finished.then(() => clear(request), () => clear(request));
}
