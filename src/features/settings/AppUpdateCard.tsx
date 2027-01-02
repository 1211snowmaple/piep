import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Loader, Progress, Switch } from "@mantine/core";
import { PiepLockup } from "@shared/ui/PiepLockup";
import { SettingRow } from "@/components/SettingRow";
import { Icons, IconSize } from "@/lib/icons";
import { APP_VERSION } from "@/lib/version";
import { errorMessage, formatDate } from "@/lib/format";
import {
  checkForAppUpdate,
  downloadAppUpdate,
  installAppUpdate,
  pendingAppUpdate,
  type Update,
} from "@/services/appUpdateApi";
import {
  APP_UPDATE_CHECK_KEY,
  describeCheckFailure,
  downloadPercent,
  noReleasePublishedYet,
  launchCheckEnabled,
  storeLaunchCheck,
  summarizeNotes,
} from "@/features/settings/appUpdate";
import { SettingsGroup, SettingsHead } from "./SettingsParts";

type Phase = "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "installing" | "error";

/**
 * localStorage は無い・読めないことがある（プライベートウィンドウ、容量超過）。
 * 設定ひとつのために画面ごと落とすほどの値ではないので、既定に倒す。
 */
function readLaunchCheck(): string | null {
  try { return window.localStorage.getItem(APP_UPDATE_CHECK_KEY); } catch { return null; }
}

function writeLaunchCheck(value: string): void {
  try { window.localStorage.setItem(APP_UPDATE_CHECK_KEY, value); } catch { /* 覚えられないだけで、確認そのものは動く。 */ }
}

/**
 * 「piepについて」の題と、アプリ自身の更新。状態は題の下の一行で言う。
 *
 * 入れ替えは押したときだけ走る。読書の途中で実行ファイルを差し替えられて
 * 再起動されるのは、便利さより先に不快さが来る。
 */
export function AppUpdateCard({ runtime }: { runtime: boolean }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [update, setUpdate] = useState<Update | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // まだ配っていないだけの状態を、壊れている状態と同じ赤さで出さない。
  const [benign, setBenign] = useState(false);
  const [failed, setFailed] = useState<"check" | "apply">("check");
  const [progress, setProgress] = useState<{ downloaded: number; total: number | null } | null>(null);
  const [launchCheck, setLaunchCheck] = useState(() => launchCheckEnabled(readLaunchCheck()));
  // 画面を離れたあとに状態を書き戻さない。確認は数秒かかることがある。
  // 付け直しで true に戻すのが要点 - StrictMode は一度剥がしてから付け直すので、
  // 立て直さないと二度目のマウントが「もう居ない」ままになり、確認結果が
  // どこにも届かず回り続ける。
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const runCheck = useCallback(async () => {
    setPhase("checking");
    setMessage(null);
    setBenign(false);
    try {
      const found = await checkForAppUpdate();
      if (!mounted.current) return;
      setUpdate(found);
      setPhase(found ? "available" : "current");
    } catch (error) {
      if (!mounted.current) return;
      const raw = errorMessage(error);
      setMessage(describeCheckFailure(raw));
      setBenign(noReleasePublishedYet(raw));
      setFailed("check");
      setPhase("error");
    }
  }, []);

  const waitForDownload = useCallback(async (done: Promise<void>) => {
    setPhase("downloading");
    try {
      await done;
      if (mounted.current) setPhase("ready");
    } catch (error) {
      if (!mounted.current) return;
      setMessage(`更新をダウンロードできませんでした（${errorMessage(error)}）`);
      setBenign(false);
      setFailed("apply");
      setPhase("error");
    }
  }, []);

  // 開いた人は確認しに来ている。押させる手間をひとつ省く。
  // 前に落とし始めた更新があれば、確認し直さずに続きから見せる。
  useEffect(() => {
    if (!runtime) return;
    const pending = pendingAppUpdate();
    if (!pending) return void runCheck();
    setUpdate(pending.update);
    void waitForDownload(pending.done);
  }, [runtime, runCheck, waitForDownload]);

  const download = () => {
    if (!update) return;
    setProgress({ downloaded: 0, total: null });
    void waitForDownload(downloadAppUpdate(update, (next) => { if (mounted.current) setProgress(next); }));
  };

  const install = async () => {
    if (!update) return;
    setPhase("installing");
    try {
      await installAppUpdate(update);
    } catch (error) {
      if (!mounted.current) return;
      setMessage(`更新を始められませんでした（${errorMessage(error)}）`);
      setBenign(false);
      setFailed("apply");
      setPhase("error");
    }
  };

  const notes = summarizeNotes(update?.body);
  const ready = phase === "ready" || phase === "installing";
  const found = update && (phase === "available" || phase === "downloading" || ready) ? update : null;
  const percent = progress ? downloadPercent(progress.downloaded, progress.total) : null;
  const check = <Button
    variant="default"
    disabled={!runtime || phase === "downloading" || ready}
    loading={phase === "checking"}
    leftSection={<Icons.retry size={IconSize.menu} />}
    onClick={() => void runCheck()}
  >更新を確認</Button>;

  return <>
    <SettingsHead
      title="piepについて"
      {...describePhase({ phase, runtime, version: update?.version, percent, message, benign, failed })}
      actions={<>
        {check}
        {ready
          ? <Button loading={phase === "installing"} onClick={() => void install()}>再起動して更新</Button>
          : found && <Button loading={phase === "downloading"} leftSection={<Icons.appUpdate size={IconSize.menu} />} onClick={download}>ダウンロード</Button>}
      </>}
    />
    <SettingsGroup title="アプリ">
      <SettingRow
        label={<PiepLockup size={30} />}
        control={<span className="settings-value">{APP_VERSION}</span>}
      >
        {phase === "downloading" && <Progress className="setting-row__progress" size={3} radius={0} value={percent ?? 100} animated={percent === null} aria-label="ダウンロードの進み具合" />}
      </SettingRow>
      <SettingRow
        label="起動時に更新を確認"
        descriptionId="launch-check"
        description="見つかったときに知らせます。更新するのは、ボタンを押したときだけです"
        control={<Switch
          aria-label="起動時に更新を確認"
          aria-describedby="launch-check"
          checked={launchCheck}
          onChange={(event) => {
            const next = event.currentTarget.checked;
            setLaunchCheck(next);
            writeLaunchCheck(storeLaunchCheck(next));
          }}
        />}
      />
    </SettingsGroup>
    {found && <SettingsGroup title={`${found.version}で変わること`} note={releaseDate(found.date)} bare>
      <div className="settings-notes">{notes ?? "変更の一覧はありません。"}</div>
    </SettingsGroup>}
  </>;
}

/** 題の下の一行。まだ配っていないだけの状態は、失敗の赤で出さない。 */
function describePhase({ phase, runtime, version, percent, message, benign, failed }: { phase: Phase; runtime: boolean; version?: string; percent: number | null; message: string | null; benign: boolean; failed: "check" | "apply" }) {
  if (!runtime) return { status: "ブラウザプレビューでは、アプリの更新を確認できません" };
  switch (phase) {
    case "checking": return { icon: <Loader size={16} />, status: "更新を確認しています" };
    case "current": return { tone: "ok" as const, status: "最新です" };
    case "available": return { tone: "info" as const, status: `${version}に更新できます`, sub: `今は${APP_VERSION}です` };
    case "downloading": return { icon: <Loader size={16} />, status: percent === null ? "ダウンロードしています" : `ダウンロードしています ${percent}%`, sub: "ダウンロードしている間も使えます" };
    case "ready":
    case "installing": return { tone: "info" as const, status: "ダウンロードしました", sub: `再起動すると${version}になります` };
    case "error": return benign
      ? { status: message }
      : { tone: "bad" as const, status: failed === "check" ? "更新を確認できませんでした" : "更新できませんでした", sub: message };
    default: return { status: "" };
  }
}

/** 公開日。読めない形で来たら出さない。 */
function releaseDate(value: string | null | undefined): string | undefined {
  const time = value ? Date.parse(value.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)? .*$/, "$1T$2Z")) : Number.NaN;
  return Number.isNaN(time) ? undefined : `${formatDate(time)}公開`;
}
