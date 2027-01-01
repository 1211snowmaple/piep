import { useEffect, useRef } from "react";

type BackWindow = Window & { piepAndroidLayerBack?: () => boolean };

const layers: Array<{ back: () => void }> = [];

/** いちばん上の面を閉じる。開いている面が無ければ false。 */
function backFromTop(): boolean {
  const top = layers[layers.length - 1];
  if (!top) return false;
  top.back();
  return true;
}

/**
 * 端末の「戻る」で、画面を移る前に閉じる面（窓・候補・選択中の帯）。後から開いた物から閉じる。
 * 面ごとに受け口を書き換えると、上の面を閉じたときに下の面の受け口まで消える。
 */
export function useBackLayer(open: boolean, onBack: () => void) {
  const latest = useRef(onBack);
  latest.current = onBack;
  useEffect(() => {
    if (!open) return;
    const layer = { back: () => latest.current() };
    layers.push(layer);
    (window as BackWindow).piepAndroidLayerBack = backFromTop;
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      if (!layers.length) delete (window as BackWindow).piepAndroidLayerBack;
    };
  }, [open]);
}
