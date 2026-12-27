/** サーバーへの接続を端末に止められたときの、許可の求め方。Android の側（`MainActivity.kt`）にある。 */
interface LocalNetworkBridge {
  request: () => void;
  openSettings: () => void;
}

declare global {
  interface Window {
    piepAndroidLocalNetwork?: LocalNetworkBridge;
    piepAndroidLocalNetworkAnswered?: (granted: boolean) => void;
  }
}

/** 許可を求めて、許されたかを返す。二度断られた後は、OS が画面を出さずに断る。 */
export function askLocalNetwork(): Promise<boolean> {
  const bridge = window.piepAndroidLocalNetwork;
  if (!bridge) return Promise.resolve(false);
  return new Promise((resolve) => {
    window.piepAndroidLocalNetworkAnswered = (granted) => {
      delete window.piepAndroidLocalNetworkAnswered;
      resolve(granted);
    };
    bridge.request();
  });
}

export const openDeviceSettings = () => window.piepAndroidLocalNetwork?.openSettings();
