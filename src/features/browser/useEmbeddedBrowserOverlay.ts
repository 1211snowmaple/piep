import { useEffect, useRef, type RefObject } from "react";
import { setEmbeddedBrowserVisible } from "@/services/browserApi";

/** pane の中で当たり判定をする位置の割合。端も含む。 */
const SAMPLE_FRACTIONS = [0.02, 0.25, 0.5, 0.75, 0.98];

function overlaps(a: DOMRect, b: DOMRect) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * Mantine は浮かぶ面を共通の portal のノードの下に置く。大きさ 0 の wrapper を足す
 * 部品もあるので、最初の子が描かれた面だと決めつけず、見える子孫をすべて測る。
 * こうすると、点の当たり判定では捉えられない小さな overlay や pointer-events:none の
 * overlay (特にツールチップ) も拾える。
 */
function portalOverlaps(bounds: DOMRect) {
  const surfaces = document.querySelectorAll<HTMLElement>("[data-portal] *");
  for (const surface of surfaces) {
    const rect = surface.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || !overlaps(bounds, rect)) continue;
    // computed style を読むと、大きなメニューではレイアウトが強制されることがある。
    // 軽い形の判定で、ネイティブの表示に重なりうると分かってから読む。
    const style = window.getComputedStyle(surface);
    if (style.display !== "none" && style.visibility !== "hidden") return true;
  }
  return false;
}

/**
 * 内蔵ブラウザーはネイティブの子 WebView。どの OS でも本体の WebView より上に合成される
 * ので、その矩形に DOM が重ねて描くもの (モーダル・ドロップダウン・通知・コマンドパレット)
 * は後ろに描かれ、見えず押せなくなる。CSS の z-index では直せないので、何かが覆う間は
 * 子 WebView を隠す。
 *
 * portal の面は、pointer を通す小さなツールチップも含め、矩形の重なりで判定する。
 * inline の overlay には、予備として点の当たり判定を残す。Mantine は高さ 0 の portal の
 * wrapper を置き、見える矩形を子孫に持たせることが多いので、形の判定では wrapper ではなく
 * 子孫を測る。
 */
export function useEmbeddedBrowserOverlay(viewportRef: RefObject<HTMLElement | null>, enabled: boolean) {
  const visibleRef = useRef(true);

  useEffect(() => {
    if (!enabled) return;
    let frame = 0;
    let disposed = false;

    const apply = (visible: boolean) => {
      if (disposed || visibleRef.current === visible) return;
      visibleRef.current = visible;
      setEmbeddedBrowserVisible(visible).catch(() => undefined);
    };

    const evaluate = () => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      const bounds = viewport.getBoundingClientRect();
      if (bounds.width < 1 || bounds.height < 1) return;
      // portal の面は正確に測る。Tooltip のような操作できない見た目だけの overlay も含む。
      // pointer-events:none のものは elementFromPoint に見えないのに、ネイティブの WebView は
      // その上に描いてしまう。
      if (portalOverlaps(bounds)) {
        apply(false);
        return;
      }
      for (const fx of SAMPLE_FRACTIONS) {
        for (const fy of SAMPLE_FRACTIONS) {
          const x = bounds.left + bounds.width * fx;
          const y = bounds.top + bounds.height * fy;
          const top = document.elementFromPoint(x, y);
          // placeholder 自身でないものは pane の上に描かれている。portal を使わない inline の
          // overlay はここで拾う。portal の pointer-events:none の面は、上の矩形の判定で扱った。
          if (top && top !== viewport && !viewport.contains(top)) {
            apply(false);
            return;
          }
        }
      }
      apply(true);
    };

    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(evaluate);
    };

    const observer = new MutationObserver(schedule);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class", "hidden", "aria-hidden"],
    });
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    // overlay は開閉がアニメーションするので、低い頻度の poll で、変更は反映されたが
    // レイアウトが落ち着いていないフレームを拾う。
    const timer = window.setInterval(schedule, 250);
    schedule();

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      window.clearInterval(timer);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      visibleRef.current = true;
    };
  }, [enabled, viewportRef]);
}
