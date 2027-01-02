import { createContext, forwardRef, startTransition, useCallback, useContext, useEffect, useMemo, useRef, useState, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from "react";
import { hasUnsavedWork } from "@/lib/unsavedGuard";
import { cancelContentTransition } from "@/lib/contentTransition";

/**
 * いまの場所にどうやって来たか。
 *
 * スクロールの扱いはこれで決まる。新しい行き先は先頭から始め、戻れば元の位置に戻し、
 * query 文字列の書き換え (タブ・絞り込み・並び順) ではページをまったく動かさない。
 */
export type NavigationType = "push" | "replace" | "pop";
export type NavigationScrollPolicy = "auto" | "top" | "preserve";

export interface NavigationOptions {
  replace?: boolean;
  /** 行き先の既定のスクロールの扱いを上書きする。 */
  scroll?: Exclude<NavigationScrollPolicy, "auto">;
}

interface RouterValue {
  pathname: string;
  search: string;
  searchParams: URLSearchParams;
  navigationType: NavigationType;
  navigationScroll: NavigationScrollPolicy;
  /** わざと同じ URL のままにする操作を、繰り返しても区別する。 */
  navigationId: number;
  /**
   * この項目がセッションの履歴の何番目にあるか。
   *
   * スクロール位置はアドレスではなくこれに結び付ける。同じ一覧を 2 回訪れれば
   * 立っていた場所は 2 つあり、その場で書き換えた query 文字列は今も 1 つの場所のまま。
   */
  historyIndex: number;
  /** ヘッダーの履歴の操作に、行き先があるか。 */
  canGoBack: boolean;
  canGoForward: boolean;
  /** 1 つ前のアドレス。このセッションがそこに積んだ場合だけ。 */
  previousEntry: string | null;
  navigate: (target: string | number, options?: NavigationOptions) => void;
}

const RouterContext = createContext<RouterValue | null>(null);

/**
 * このセッションが作るすべての項目に刻む。
 *
 * `history` は項目の数は分かるが、どれを表示中かは分からない。デスクトップのウィンドウには
 * 頼れるブラウザーの操作部もないので、自前の番号がないと、進むボタンは効くかどうかに
 * かかわらず光り続け、同じアドレスの項目はすべて 1 つのスクロール位置を共有してしまう。
 */
const HISTORY_INDEX_KEY = "piepHistoryIndex";

function readLocation() {
  const raw = window.location.hash.replace(/^#/, "") || "/";
  const url = new URL(raw, "https://piep.local");
  return { pathname: url.pathname || "/", search: url.search };
}

function readHistoryIndex(): number | null {
  const state = window.history.state as Record<string, unknown> | null;
  const value = state?.[HISTORY_INDEX_KEY];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function stampHistoryIndex(index: number, href = window.location.href) {
  window.history.replaceState({ ...window.history.state, [HISTORY_INDEX_KEY]: index }, "", href);
}

interface AppRouterProps {
  children: ReactNode;
  confirmNavigation?: () => Promise<boolean>;
}

export function AppRouter({ children, confirmNavigation }: AppRouterProps) {
  const [location, setLocation] = useState(() => ({
    ...readLocation(),
    navigationType: "push" as NavigationType,
    navigationScroll: "auto" as NavigationScrollPolicy,
    navigationId: 0,
    index: readHistoryIndex() ?? 0,
  }));
  const locationRef = useRef(location);
  locationRef.current = location;
  const setNextLocation = useCallback((next: typeof location) => {
    if (next.pathname === locationRef.current.pathname) {
      // query 文字列の変化はタブ・絞り込み・制御された入力を動かす。経路の bundle は読み込まないので、
      // URL と同期したままにする。
      setLocation(next);
      return;
    }
    cancelContentTransition();
    startTransition(() => setLocation(next));
  }, []);
  const confirmationPending = useRef(false);
  const confirmNavigationRef = useRef(confirmNavigation);
  confirmNavigationRef.current = confirmNavigation;
  const authorizedPopIndexRef = useRef<number | null>(null);
  const pendingPopRef = useRef<{
    fromIndex: number;
    toIndex: number;
    rollbackComplete: boolean;
    decision: boolean | null;
    /** アプリ内の移動の確認中に届いた移動。取り消すだけで、判断はもう一方に任せる。 */
    passive?: boolean;
  } | null>(null);
  const indexRef = useRef(location.index);
  const navigationIdRef = useRef(location.navigationId);
  /** 到達した一番先の項目。「進む」はここで尽きる。 */
  const furthestRef = useRef(location.index);
  /** 各項目が表示しているもの。「X へ戻る」の操作が、1 つ前が X かどうかを判断できる。 */
  const entriesRef = useRef(new Map<number, string>([[location.index, `${location.pathname}${location.search}`]]));
  // 履歴を 1 つ動くと hashchange と popstate の両方が上がることがある。これがないと
  // 2 回目の通知で移動をやり直し、誤った位置を復元する。
  // URL は履歴の項目の識別子ではない。経路を変える replace で隣り合う 2 つの項目が
  // 同じ URL になることがあり、その場合も戻る操作は手前の項目の index
  // (とスクロール位置) を届ける必要がある。
  const lastHandledEntry = useRef<{ href: string; index: number } | null>(null);
  useEffect(() => {
    if (!window.location.hash) {
      window.history.replaceState({ [HISTORY_INDEX_KEY]: indexRef.current }, "", `${window.location.pathname}${window.location.search}#/`);
    } else if (readHistoryIndex() === null) {
      stampHistoryIndex(indexRef.current);
    }
    lastHandledEntry.current = { href: window.location.href, index: readHistoryIndex() ?? indexRef.current };
    // pushState はどちらのイベントも上げないので、ここに来るのは利用者の戻る・進むか、
    // アプリの外から来たアドレス。後者は現在の項目の後ろに入り、先にあった項目を捨てる。
    const applyPop = (index: number) => {
      const next = readLocation();
      indexRef.current = index;
      furthestRef.current = Math.max(furthestRef.current, index);
      entriesRef.current.set(index, `${next.pathname}${next.search}`);
      // 経路は分割した bundle の評価中に suspend することがある。場所の変更を transition として扱い、
      // 一瞬だけ経路の fallback に置き換えず、描き終えた画面を React に残させる。
      setNextLocation({ ...next, navigationType: "pop", navigationScroll: "auto", navigationId: ++navigationIdRef.current, index });
    };
    const finishPendingPop = () => {
      const pending = pendingPopRef.current;
      if (pending?.rollbackComplete && pending.passive) { pendingPopRef.current = null; return; }
      if (!pending?.rollbackComplete || pending.decision === null) return;
      pendingPopRef.current = null;
      confirmationPending.current = false;
      if (!pending.decision) return;
      // 断った移動は、まず実際の履歴の移動で取り消してある。確定したら同じ移動をやり直す。
      // どちらの URL もその場で書き換えず、2 つの項目とその state を保つ。
      authorizedPopIndexRef.current = pending.toIndex;
      window.history.go(pending.toIndex - pending.fromIndex);
    };
    let settling = 0;
    const update = () => {
      const href = window.location.href;
      let index = readHistoryIndex();
      if (index === null) {
        index = indexRef.current + 1;
        stampHistoryIndex(index);
        furthestRef.current = index;
      }

      const pending = pendingPopRef.current;
      if (pending) {
        if (pending.rollbackComplete && index !== pending.fromIndex) {
          // 確認の窓が出ている間に、もう一度戻った。通すと、答える前に書きかけの画面が消える。
          pending.rollbackComplete = false;
          window.history.go(pending.fromIndex - index);
          return;
        }
        if (pending.rollbackComplete) return;
        if (index === pending.fromIndex) {
          // ブラウザーは、アプリがまだ描いている項目に実際に戻った。ここでは `href` が
          // lastHandledHref と同じことがあるので、下の hashchange/popstate の重複の確認より
          // 先に処理する必要がある。
          pending.rollbackComplete = true;
          lastHandledEntry.current = { href, index };
          finishPendingPop();
          return;
        }
        // 1 回の移動で hashchange と popstate の両方が出ることがある。巻き戻している間は、
        // 断った行き先からの通知をすべて無視する。
        if (index === pending.toIndex) return;
        // 巻き戻しの途中に別の移動が割り込むと、着く先がずれる。落ち着いてから測り直す。
        window.clearTimeout(settling);
        settling = window.setTimeout(() => {
          const at = readHistoryIndex();
          if (pendingPopRef.current === pending && !pending.rollbackComplete && at !== null && at !== pending.fromIndex) window.history.go(pending.fromIndex - at);
        }, 60);
        return;
      }

      if (lastHandledEntry.current?.href === href && lastHandledEntry.current.index === index) return;

      if (authorizedPopIndexRef.current === index) {
        authorizedPopIndexRef.current = null;
        lastHandledEntry.current = { href, index };
        applyPop(index);
        return;
      }

      const confirm = confirmNavigationRef.current;
      if (hasUnsavedWork("navigate") && confirm) {
        const fromIndex = indexRef.current;
        const fromEntry = lastHandledEntry.current;
        const rollback = fromIndex - index;
        if (fromEntry && rollback !== 0 && confirmationPending.current) {
          pendingPopRef.current = { fromIndex, toIndex: index, rollbackComplete: false, decision: null, passive: true };
          window.history.go(rollback);
          return;
        }
        if (fromEntry && rollback !== 0) {
          confirmationPending.current = true;
          const toIndex = index;
          // ブラウザーはもう移動している。出発点も行き先も上書きしないよう、実際の移動で
          // 現在の経路に戻す。その移動と利用者の判断の両方が終わるまで、React は
          // 出発点を描き続ける。
          pendingPopRef.current = {
            fromIndex,
            toIndex,
            rollbackComplete: false,
            decision: null,
          };
          window.history.go(rollback);
          void confirm()
            .then((discard) => {
              const active = pendingPopRef.current;
              if (!active || active.fromIndex !== fromIndex || active.toIndex !== toIndex) return;
              active.decision = discard;
              finishPendingPop();
            })
            .catch(() => {
              const active = pendingPopRef.current;
              if (!active || active.fromIndex !== fromIndex || active.toIndex !== toIndex) return;
              active.decision = false;
              finishPendingPop();
            });
          return;
        }
      }

      lastHandledEntry.current = { href, index };
      applyPop(index);
    };
    window.addEventListener("hashchange", update);
    window.addEventListener("popstate", update);
    return () => { window.clearTimeout(settling); window.removeEventListener("hashchange", update); window.removeEventListener("popstate", update); };
  }, [setNextLocation]);
  const commitNavigation = useCallback((target: string | number, options?: NavigationOptions) => {
    if (typeof target === "number") {
      authorizedPopIndexRef.current = indexRef.current + target;
      window.history.go(target);
      return;
    }
    const next = target.startsWith("/") ? target : `/${target}`;
    const href = `${window.location.pathname}${window.location.search}#${next}`;
    if (options?.replace) {
      window.history.replaceState({ [HISTORY_INDEX_KEY]: indexRef.current }, "", href);
      lastHandledEntry.current = { href: window.location.href, index: indexRef.current };
      entriesRef.current.set(indexRef.current, next);
      setNextLocation({ ...readLocation(), navigationType: "replace", navigationScroll: options.scroll ?? "auto", navigationId: ++navigationIdRef.current, index: indexRef.current });
    } else if (`#${next}` !== window.location.hash) {
      // hash への代入ではなく pushState を使う。代入でできる項目には state がないので、
      // 後から 1 つ前の項目と区別できない。
      const index = indexRef.current + 1;
      window.history.pushState({ [HISTORY_INDEX_KEY]: index }, "", href);
      indexRef.current = index;
      // push すると、先にあった項目はすべて捨てられる。
      furthestRef.current = index;
      for (const known of [...entriesRef.current.keys()]) if (known > index) entriesRef.current.delete(known);
      entriesRef.current.set(index, next);
      lastHandledEntry.current = { href: window.location.href, index };
      setNextLocation({ ...readLocation(), navigationType: "push", navigationScroll: options?.scroll ?? "auto", navigationId: ++navigationIdRef.current, index });
    } else if (options?.scroll === "top") {
      // 表示中の棚を選び直す、Spotlight でいまの画面を選ぶ、といった操作も「先頭へ連れていけ」という
      // 指示。履歴の項目は重ねないが、何度押してもスクロールの復元が応えられるように、
      // 移動としては新しく通知する。
      setNextLocation({ ...readLocation(), navigationType: "replace", navigationScroll: "top", navigationId: ++navigationIdRef.current, index: indexRef.current });
    }
  }, [setNextLocation]);
  const navigate = useCallback((target: string | number, options?: NavigationOptions) => {
    if (target === 0) return;
    if (typeof target === "string") {
      const next = target.startsWith("/") ? target : `/${target}`;
      if (`#${next}` === window.location.hash) {
        if (options?.scroll === "top") commitNavigation(target, options);
        return;
      }
    }
    if (!hasUnsavedWork("navigate") || !confirmNavigation) {
      commitNavigation(target, options);
      return;
    }
    // モーダルが開く途中の連打で、確認の画面が積み重なっていた。最初に指定した行き先を優先する。
    if (confirmationPending.current) return;
    confirmationPending.current = true;
    void confirmNavigation()
      .then((discard) => { if (discard) commitNavigation(target, options); })
      .catch(() => undefined)
      .finally(() => { confirmationPending.current = false; });
  }, [commitNavigation, confirmNavigation]);
  const value = useMemo<RouterValue>(() => ({
    pathname: location.pathname,
    search: location.search,
    searchParams: new URLSearchParams(location.search),
    navigationType: location.navigationType,
    navigationScroll: location.navigationScroll,
    navigationId: location.navigationId,
    historyIndex: location.index,
    canGoBack: location.index > 0,
    canGoForward: location.index < furthestRef.current,
    previousEntry: entriesRef.current.get(location.index - 1) ?? null,
    navigate,
  }), [location, navigate]);
  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export function useAppRouter() {
  const value = useContext(RouterContext);
  if (!value) throw new Error("useAppRouter must be used inside AppRouter");
  return value;
}

export function useAppNavigate() { return useAppRouter().navigate; }

/** query 文字列がどうであれ、同じ画面かどうか。 */
function sameScreen(a: string, b: string) {
  return a.split("?")[0] === b.split("?")[0];
}

/**
 * 画面の 2 枚目を開かずに、元の画面へ戻る。
 *
 * 「作品の詳細へ戻る」で push すると、ヘッダーの戻るボタンはいま閉じた画面を指し、
 * 開いた複製には、残してきたタブ・絞り込み・スクロール位置がない。操作が指す場所が
 * そのまま 1 つ前の項目なら、戻るのがその意味になる。
 */
export function useReturnTo() {
  const { canGoBack, navigate, previousEntry } = useAppRouter();
  return useCallback((to: string) => {
    if (canGoBack && previousEntry && sameScreen(previousEntry, to)) navigate(-1);
    else navigate(to);
  }, [canGoBack, navigate, previousEntry]);
}

export function useAppSearchParams(): [URLSearchParams, (params: URLSearchParams, options?: { replace?: boolean }) => void] {
  // 依存はオブジェクトの中の値ではなく、値そのものを取り出して並べる。
  // `router.navigate` のような形は、依存として正しく追えない。
  const { navigate, pathname, searchParams } = useAppRouter();
  const setSearchParams = useCallback((params: URLSearchParams, options?: { replace?: boolean }) => {
    navigate(`${pathname}${params.size ? `?${params.toString()}` : ""}`, options);
  }, [navigate, pathname]);
  return [searchParams, setSearchParams];
}

export function matchPath(pattern: string, pathname: string): Record<string, string> | null {
  const patternParts = pattern.split("/").filter(Boolean);
  const pathParts = pathname.split("/").filter(Boolean);
  const params: Record<string, string> = {};
  let pathIndex = 0;
  for (const patternPart of patternParts) {
    const optional = patternPart.startsWith(":") && patternPart.endsWith("?");
    if (patternPart.startsWith(":")) {
      const name = patternPart.slice(1, optional ? -1 : undefined);
      const value = pathParts[pathIndex];
      if (value === undefined && !optional) return null;
      if (value !== undefined) {
        try {
          params[name] = decodeURIComponent(value);
        } catch {
          // 外から来た壊れた hash は、アプリ全体の描画で例外にせず、「見つからない」の経路を描く。
          return null;
        }
        pathIndex += 1;
      }
    } else {
      if (pathParts[pathIndex] !== patternPart) return null;
      pathIndex += 1;
    }
  }
  return pathIndex === pathParts.length ? params : null;
}

export function useRouteParams(pattern: string) {
  const { pathname } = useAppRouter();
  return matchPath(pattern, pathname) ?? {};
}

interface AppLinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> { to: string }

export const AppLink = forwardRef<HTMLAnchorElement, AppLinkProps>(({ to, onClick, ...others }, ref) => {
  const navigate = useAppNavigate();
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(to);
  };
  return <a ref={ref} href={`#${to}`} onClick={handleClick} {...others} />;
});

AppLink.displayName = "AppLink";
