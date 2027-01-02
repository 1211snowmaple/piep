import { openUrl } from "@tauri-apps/plugin-opener";
import { sourcePageUrl } from "@shared/sourcePageUrl";
import { useAppNavigation } from "./appHistory";
import { CheckTargetButton } from "./GroupContinue";
import { Icons } from "./icons";
import { nativeBrowser, setSourcePage, type BrowserSource } from "./sourceBrowser";

/** 見出しの右上の角。新作の確認と、取得元のページ。並びはデスクトップ版と同じ。 */
export function SourceActions({ kind, source, sourceKey, name }: { kind: "author" | "series"; source: string; sourceKey: string; name: string }) {
  const navigation = useAppNavigation();
  const page = sourcePageUrl(source, sourceKey, kind === "author" ? "person" : "series");
  const inApp = page !== null && nativeBrowser() !== null;
  return <div className="corner-actions">
    <CheckTargetButton kind={kind} source={source} sourceKey={sourceKey} name={name} />
    {page && <button type="button" className="corner-action" aria-label={inApp ? "取得元をアプリ内で開く" : "取得元をブラウザで開く"} title={inApp ? "アプリ内で開く" : "ブラウザで開く"} onClick={() => {
      if (!inApp) { void openUrl(page); return; }
      setSourcePage(source as BrowserSource, page);
      navigation.push({ page: { name: "browse", source: source as BrowserSource }, reader: null });
    }}>{inApp ? <Icons.inAppBrowser aria-hidden="true" /> : <Icons.externalLink aria-hidden="true" />}</button>}
  </div>;
}
