import { useEffect, useState, type ReactNode } from "react";
import { ActionIcon, Alert, Button, Checkbox, Code, Group, Loader, Menu, Modal, Progress, Stack, Switch, Text, Textarea, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { QRCodeSVG } from "qrcode.react";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { autoSendQuietMinutes } from "@/lib/advancedSettings";
import { errorMessage, formatNumber, formatFreshness } from "@/lib/format";
import { SettingRow } from "@/components/SettingRow";
import { backupProblems } from "@/lib/serverBackup";
import { Icons, IconSize } from "@/lib/icons";
import { isNewer, windowLabel } from "@/lib/serverFormat";
import { APP_VERSION } from "@/lib/version";
import { openExternalUrl } from "@/services/openerApi";
import {
  serverAdminLink,
  serverCheckRemoteUpdate,
  serverConnectRemote,
  serverCreateReaderPairing,
  serverDisconnectRemote,
  serverRemoteDevices,
  serverRemoteStatus,
  serverSetRemoteSaveRequests,
  serverSetRemoteShelfReader,
  serverSendNow,
  serverSendStop,
  serverSetAutoSend,
  serverSetNotices,
  serverStatus,
  serverUpdateRemote,
  type DesktopServerStatus,
  type RemoteServerStatus,
  type ServerDevice,
  type ServerPairing,
} from "@/services/serverApi";
import { ServerBackupRow } from "./ServerBackupRow";
import { ServerUpdateRows, ServerUpdatesSwitch } from "./ServerUpdateRows";
import { SettingsGroup, SettingsHead } from "./SettingsParts";

// 単独サーバーも Android 版も、デスクトップ版と同じリリースに載る。
const RELEASES_URL = "https://github.com/1211snowmaple/piep/releases/latest";
const SERVER_GUIDE_URL = "https://1211snowmaple.github.io/piep/guide/05-server";
const STATUS_KEY = ["server-status"];
const REMOTE_STATUS_KEY = "server-remote-status";

/** サーバーが 401 を返したときの文言（`sync_send.rs`）。登録文字列でしか直らない。 */
const REGISTRATION_LOST = "登録が残っていません";

/** 送信の段どりを、そのまま画面の言葉にする。 */
const SEND_PHASE: Record<string, string> = {
  pull: "携帯のお気に入りを取り込んでいます",
  prepare: "同期の準備をしています",
  snapshot: "ライブラリの写しを作っています",
  manifest: "サーバーにある部分と照合しています",
  upload: "送っています",
  database: "データを送っています",
  commit: "サーバーに組み立てを依頼しています",
  assemble: "サーバーでライブラリを組み立てています",
};

/** 送信を四つの段にまとめる。細かい段どりは反映状況の文が言う。 */
const SEND_STAGE: Record<string, number> = {
  pull: 1, prepare: 1, snapshot: 1, manifest: 2, upload: 3, commit: 4, assemble: 4,
};
const SEND_STAGES = 4;

/** 今の段の残り時間の目安。始まったばかりの速さは当てにならないので、10 秒までは出さない。 */
export function stageRemaining(startedAt: string | null, done: number, total: number, now = Date.now()): string | null {
  if (!startedAt || done <= 0 || total <= 0) return null;
  const elapsed = now - new Date(startedAt).getTime();
  if (!(elapsed >= 10_000)) return null;
  const minutes = Math.ceil((elapsed * Math.max(0, total - done)) / done / 60_000);
  return minutes <= 1 ? "この段階はあと1分以内の見込み" : `この段階はあと約${formatNumber(minutes)}分`;
}

type Perform = (action: () => Promise<DesktopServerStatus | void>, name?: string) => Promise<void>;

interface CardProps {
  status: DesktopServerStatus;
  /** 何かの操作が走っている間は、ほかの操作を止める。 */
  pending: boolean;
  /** 走っている操作の名前。そのボタンだけ回す。 */
  active: string | null;
  perform: Perform;
  /** 直前の操作が失敗した理由。次の操作を始めるまで残す。 */
  problem: string | null;
}

export function ServerSection({ runtime }: { runtime: boolean }) {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: STATUS_KEY,
    queryFn: serverStatus,
    refetchInterval: (query) => (query.state.data?.send.running ? 1_000 : 5_000),
  });
  const [problem, setProblem] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const perform: Perform = async (action, name) => {
    setPending(true);
    setActive(name ?? null);
    setProblem(null);
    try {
      const next = await action();
      if (next) queryClient.setQueryData(STATUS_KEY, next);
      await status.refetch();
      await queryClient.invalidateQueries({ queryKey: [REMOTE_STATUS_KEY] });
    } catch (error) {
      setProblem(errorMessage(error));
    } finally {
      setPending(false);
      setActive(null);
    }
  };

  const data = status.data;
  if (!data) return status.error
    ? <SettingsHead beta title="サーバー" tone="bad" status="サーバーの状態を確認できません" sub={errorMessage(status.error)} />
    : <SettingsHead beta title="サーバー" icon={<Loader size={16} />} status={runtime ? "サーバーの状態を確認しています" : "サーバーの操作はデスクトップアプリで利用できます"} />;
  const cardProps = { status: data, pending, active, perform, problem };
  return data.remote ? <ConnectedRemote {...cardProps} /> : <ConnectRemoteCard {...cardProps} readOnly={!runtime} />;
}

function CopyValue({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return <Tooltip label={copied ? "コピーしました" : label}>
    <ActionIcon size={36} variant="default" aria-label={label} onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true)).catch(() => undefined)}>
      {copied ? <Icons.confirm size={IconSize.menu} /> : <Icons.copy size={IconSize.menu} />}
    </ActionIcon>
  </Tooltip>;
}

function hostOf(url: string | undefined): string {
  if (!url) return "サーバー";
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

interface RemoteView {
  tone: "ok" | "busy" | "bad";
  headline: string;
  summary: string | null;
}

/** 状況の見出し。確かめたことだけを書く。接続しているだけでは、携帯から読めるとは言えない。 */
export function remoteView({ name, details, offline, registrationLost, sending, checkedAt }: {
  name: string;
  details: RemoteServerStatus | undefined;
  offline: boolean;
  registrationLost: boolean;
  sending: boolean;
  checkedAt: number;
}): RemoteView {
  const update = details?.update;
  const applying = update?.phase.state === "applying" ? update.phase.version ?? "" : null;
  if (registrationLost) {
    return { tone: "bad", headline: `${name} の登録が残っていません`, summary: "もう一度登録すると、今の設定のまま続けられます。" };
  }
  if (applying !== null) {
    return { tone: "busy", headline: `${applying} に更新しています`, summary: "数十秒ほど止まります。" };
  }
  if (offline) {
    return {
      tone: "bad",
      headline: `${name} に接続できません`,
      summary: `サーバーが止まっているか、ネットワークに届いていません。${details ? `下は ${formatFreshness(checkedAt)} の内容です。` : ""}`,
    };
  }
  if (!details) return { tone: "busy", headline: `${name} を確認しています`, summary: null };
  if (sending) return { tone: "busy", headline: `${name} と同期しています`, summary: null };
  if (update && hasNewVersion(details)) {
    return {
      tone: "ok",
      headline: "新しいバージョンがあります",
      summary: update.auto
        ? update.window ? `次の ${windowLabel(update.window)} に自動で更新します。` : "夜間に自動で更新します。"
        : "自動更新は切っています。押すと更新します。",
    };
  }
  return { tone: "ok", headline: `${name} に接続しています`, summary: null };
}

function hasNewVersion(details: RemoteServerStatus): boolean {
  const update = details.update;
  if (!update?.latest) return false;
  return isNewer(update.latest, details.version) && !(update.skipped ?? []).includes(update.latest);
}

/** 次にすることを 1 つだけ示す。同時に 2 つは光らせない。 */
export function nextAction(details: RemoteServerStatus | undefined, phones: number): "send" | "phone" | "update" | null {
  if (!details) return null;
  if (details.shelf === null) return "send";
  if (phones === 0) return "phone";
  if (hasNewVersion(details)) return "update";
  return null;
}

function versionFact(details: RemoteServerStatus | undefined, offline: boolean): string {
  if (!details) return offline ? "読めませんでした" : "確認しています";
  const update = details.update;
  if (!update || offline) return details.version;
  if (hasNewVersion(details)) return `${details.version}（${update.latest} があります）`;
  if (update.latest && update.lastCheckedAt) return `${details.version}・最新・${formatFreshness(update.lastCheckedAt)}に確認`;
  return `${details.version}・まだ確認していません`;
}

function Reconnect({ pending, active, perform }: Pick<CardProps, "pending" | "active" | "perform">) {
  const [text, setText] = useState("");
  return <div className="settings-group"><div className="settings-steps">
    <div className="settings-step__body">
      <p>サーバーで <Code>piep-server admin-pair --replace</Code> を実行し、表示された登録文字列を貼り付けてください。</p>
      <Textarea aria-label="新しい登録文字列" placeholder="登録文字列を貼り付け" autosize minRows={2} maxRows={5} value={text} onChange={(event) => setText(event.currentTarget.value)} />
      <div className="settings-step__actions">
        <Button disabled={!text.trim() || pending} loading={active === "reconnect"} onClick={() => void perform(async () => { const next = await serverConnectRemote(text); setText(""); return next; }, "reconnect")}>登録し直す</Button>
      </div>
    </div>
  </div></div>;
}

function ConnectedRemote(props: CardProps) {
  const { status, pending, active, perform, problem } = props;
  const remote = status.remote;
  const [adding, setAdding] = useState(false);
  const details = useQuery({
    queryKey: [REMOTE_STATUS_KEY, remote?.url],
    queryFn: serverRemoteStatus,
    enabled: Boolean(remote),
    refetchInterval: (query) => (query.state.data?.update?.phase.state === "applying" || query.state.data?.backup?.running ? 2_000 : 15_000),
    retry: false,
  });
  const remoteDevices = useQuery({
    queryKey: ["server-remote-devices", remote?.url],
    queryFn: serverRemoteDevices,
    enabled: adding,
    refetchInterval: 3_000,
    retry: false,
  });
  const { refetch: refetchDetails } = details;
  const lastFinished = status.lastSend.finishedAt;
  useEffect(() => {
    if (lastFinished) void refetchDetails();
  }, [lastFinished, refetchDetails]);

  const connectionError = details.error ? errorMessage(details.error) : null;
  const offline = Boolean(connectionError);
  const registrationLost = connectionError?.includes(REGISTRATION_LOST) ?? false;
  const data = details.data;
  const name = data?.serverName ?? hostOf(remote?.url);
  const send = status.send;
  const last = status.lastSend;
  const received = status.lastReceived;
  const view = remoteView({ name, details: data, offline, registrationLost, sending: send.running, checkedAt: details.dataUpdatedAt });
  const unreachedHosts = (data?.notify ?? []).filter((target) => target.failed).map((target) => target.host);
  const phones = (data?.devices ?? []).filter((device) => device.role === "reader");
  const next = offline ? null : nextAction(data, phones.length);
  const update = data?.update;
  const fresh = data ? hasNewVersion(data) : false;
  const applying = update?.phase.state === "applying";
  const fraction = send.bytesTotal > 0 ? Math.min(100, Math.floor((send.bytesDone / send.bytesTotal) * 100)) : 0;
  const sendTitle = send.phase === "upload" ? `送っています ${fraction}%` : send.message ?? SEND_PHASE[send.phase] ?? "送っています";
  const checkingParts = send.phase === "manifest" && send.filesTotal > 0;
  const transferProgress = !send.running ? null : send.phase === "upload" ? fraction
    : checkingParts ? Math.min(100, 100 * send.filesDone / send.filesTotal) : null;
  const stage = SEND_STAGE[send.phase];
  const remaining = checkingParts
    ? stageRemaining(send.phaseStartedAt, send.filesDone, send.filesTotal)
    : send.phase === "upload" ? stageRemaining(send.phaseStartedAt, send.bytesDone, send.bytesTotal) : null;
  const sendStage = send.running && stage ? [`段階 ${stage} / ${SEND_STAGES}`, remaining].filter(Boolean).join("・") : null;
  const lastError = last.error && last.error !== connectionError ? last.error : null;
  const publishedAt = last.publishedAt ?? (last.error ? null : last.finishedAt);
  const wait = status.autoSendWait;
  const showWait = wait && (status.hasUnsentChanges || wait.retry);
  const waitTime = wait && (wait.seconds < 60 ? "あと1分以内の見込み" : `あと約${Math.ceil(wait.seconds / 60)}分`);
  let shelfProgress = data?.shelf ? "サーバーのライブラリは最新です" : "サーバーの状態を確認しています";
  if (send.running) shelfProgress = sendTitle;
  else if (offline) shelfProgress = "サーバーに接続できません";
  else if (data?.shelfPending) shelfProgress = data.shipment?.restarting
    ? "サーバーの再起動を待っています。終わると、新しいライブラリを読めます"
    : "サーバーを再起動すると、新しいライブラリを読めます";
  else if (data?.shipment?.state === "assembling") shelfProgress = SEND_PHASE.assemble;
  else if (showWait) shelfProgress = `${wait.retry ? "もう一度同期する" : "自動の同期"}まで ${waitTime}`;
  else if (send.phase === "canceled") shelfProgress = "同期を中止しました。次は続きから始めます";
  else if (status.hasUnsentChanges) shelfProgress = status.autoSend
    ? "まだ同期していない変更があります。自動の同期を待っています"
    : "まだ同期していない変更があります";
  else if (last.error) shelfProgress = "前回の同期は終わっていません";
  else if (data?.shelf === null) shelfProgress = "まだ同期していません。最初の同期で、携帯から読めるようになります";
  else if (data?.shelf?.searchReady === false) shelfProgress = "ライブラリは読めます。検索の準備はまだ完了していません";

  // 問題は、それが起きた行に書く。上に並べると、どれのことか探すことになり、下の行も動く。
  const syncProblems = [
    lastError,
    received.error && received.error !== connectionError ? `サーバーで保存した作品を受け取れませんでした: ${received.error}` : null,
  ].filter((note): note is string => Boolean(note));
  const expired = (data?.updates?.sources ?? []).filter((source) => source.expired).length;
  const problems = syncProblems.length + expired + (data?.backup ? backupProblems(data.backup).length : 0) + (update?.lastError ? 1 : 0) + (unreachedHosts.length ? 1 : 0);
  const serverNewer = data ? isNewer(data.version, APP_VERSION) : false;
  const oddConnectionError = connectionError && !registrationLost && !connectionError.includes("接続できません") ? connectionError : null;

  const checkOrUpdate = () => {
    if (fresh) return void perform(serverUpdateRemote, "update");
    // 管理画面のないサーバーには確認だけの口がない。頼めば確かめて当ててくれる。
    return void perform(data?.adminWeb ? async () => { await serverCheckRemoteUpdate(); } : serverUpdateRemote, "update");
  };
  const openAdmin = () => {
    if (data?.adminWeb !== "available") return void openExternalUrl(`${SERVER_GUIDE_URL}#管理画面`);
    return void perform(async () => { await openExternalUrl(await serverAdminLink()); }, "admin");
  };
  const confirmDisconnect = () => modals.openConfirmModal({
    title: `この PC と ${name} の接続を解除しますか？`,
    children: (
      <Stack gap="xs">
        <Text size="sm">消えるのは、この PC に保存した鍵だけです。自動で送る設定と、知らせの受け取りも切ります。サーバーのライブラリと携帯の登録はそのまま残ります。</Text>
        <Text size="sm">接続し直すときは、管理画面の「端末」にある「別の PC へ入れ替える」を使います。管理画面を使えないときは、サーバーで <Code>piep-server admin-pair --replace</Code> を実行します。</Text>
      </Stack>
    ),
    labels: { confirm: "接続を解除", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => void perform(serverDisconnectRemote),
  });

  const head = problem
    ? { tone: "bad" as const, status: "操作できませんでした", sub: problem }
    : view.tone === "bad"
      ? { tone: "bad" as const, status: view.headline, sub: oddConnectionError ?? view.summary }
      : view.tone === "busy"
        ? { icon: <Loader size={16} />, status: view.headline, sub: view.summary }
        : problems
          ? { tone: "bad" as const, status: `${problems}件の問題があります`, sub: name }
          : { tone: "ok" as const, status: view.headline, sub: view.summary };
  const unknown = offline ? "読めませんでした" : "確認しています";

  return (
    <>
      <SettingsHead
        beta
        title="サーバー"
        {...head}
        actions={<>
          {offline && !registrationLost && !applying && <Button variant="default" loading={details.isFetching} onClick={() => void details.refetch()}>もう一度確認</Button>}
          <Button variant="default" disabled={pending || offline || !data?.adminWeb} loading={active === "admin"} rightSection={<Icons.externalLink size={IconSize.menu} />} onClick={openAdmin}>管理画面を開く</Button>
          <Menu position="bottom-end" width={240}>
            <Menu.Target><ActionIcon size={36} variant="default" aria-label="その他"><Icons.more size={IconSize.menu} /></ActionIcon></Menu.Target>
            <Menu.Dropdown>
              <Menu.Item color="red" disabled={pending} onClick={confirmDisconnect}>この PC との接続を解除</Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </>}
      />
      {registrationLost && <Reconnect pending={pending} active={active} perform={perform} />}

      <SettingsGroup title="いまの状態">
        <SettingRow
          icon={<Icons.sync size={IconSize.menu} />}
          label="ライブラリの同期"
          description={<>
            <span role="status">{shelfProgress}</span>{sendStage && <span>（{sendStage}）</span>}
            {syncProblems.map((note) => <span key={note} className="settings-range settings-error">{note}</span>)}
            {received.conflicts > 0 && <span className="settings-range">サーバーで保存した作品のうち{formatNumber(received.conflicts)}件は、この PC でも別の版を保存していたので、この PC の版を残しました</span>}
          </>}
          aside={send.running
            ? transferProgress === null ? "終わるまで、携帯には前の内容が出ます" : `${checkingParts ? "照合済み " : ""}${formatNumber(send.filesDone)} / ${formatNumber(send.filesTotal)} 部分`
            : publishedAt ? `前回 ${formatFreshness(publishedAt)}` : undefined}
          control={send.running
            ? <DangerButton title="送り終えた分はサーバーに残り、次はその続きから送ります" onClick={() => void perform(serverSendStop)}>中止</DangerButton>
            : <Button variant={next === "send" ? "filled" : "default"} disabled={pending || offline} loading={active === "send"} onClick={() => void perform(serverSendNow, "send")}>今すぐ同期</Button>}
        >
          {transferProgress !== null && <Progress className="setting-row__progress" size={3} radius={0} value={transferProgress} aria-label={checkingParts ? "差分の照合の進み具合" : "転送の進み具合"} />}
        </SettingRow>
        {data?.updates && <ServerUpdateRows updates={data.updates} disabled={pending || offline} active={active} perform={perform} />}
        {data?.backup && <ServerBackupRow backup={data.backup} disabled={pending || offline} active={active} perform={perform} />}
        <SettingRow
          icon={<Icons.appUpdate size={IconSize.menu} />}
          label="サーバーの更新"
          description={<>
            {data ? versionFact(data, offline) : unknown}
            {update === null && "・このサーバーは自分では更新しません"}
            {serverNewer && <span className="settings-range settings-error">サーバーの方が新しいバージョンです。同期できないときは、このアプリを更新してください</span>}
            {update?.lastError && <span className="settings-range settings-error">更新できませんでした: {update.lastError}</span>}
          </>}
          aside={update ? update.auto ? `自動更新 ${update.window ? windowLabel(update.window) : "夜間"}` : "自動更新はオフ" : undefined}
          control={<Button variant={next === "update" ? "filled" : "default"} disabled={pending || offline || applying || !update} loading={active === "update" || applying} onClick={checkOrUpdate}>{fresh ? `${update?.latest} に更新` : "更新を確認"}</Button>}
        />
      </SettingsGroup>

      <SettingsGroup
        title="携帯"
        note="「閲覧」はライブラリを読む許可、「保存」は携帯から作品を保存する許可です"
        action={<Button variant={next === "phone" ? "filled" : "default"} disabled={pending || offline} leftSection={<Icons.add size={IconSize.menu} />} onClick={() => setAdding(true)}>携帯を追加</Button>}
      >
        {phones.map((phone) => {
          const permission = (kind: "read" | "save", checked: boolean, allowed: boolean) => <Checkbox
            label={kind === "read" ? "閲覧" : "保存"}
            aria-label={`${phone.name}の${kind === "read" ? "閲覧" : "保存"}`}
            checked={checked}
            disabled={pending || offline || !allowed}
            onChange={(event) => {
              const allow = event.currentTarget.checked;
              void perform(async () => {
                await (kind === "read" ? serverSetRemoteShelfReader(phone.id, allow) : serverSetRemoteSaveRequests(phone.id, allow));
                await refetchDetails();
              });
            }}
          />;
          return <SettingRow
            key={phone.id}
            icon={<Icons.phone size={IconSize.menu} />}
            label={phone.name || "Android 端末"}
            description={phone.lastSeenAt ? `最終接続 ${formatFreshness(phone.lastSeenAt)}` : "まだ接続していません"}
            control={(phone.readsShelf !== undefined || phone.requestsSaves !== undefined) && <div className="settings-checks">
              {phone.readsShelf !== undefined && permission("read", phone.readsShelf === true, true)}
              {phone.requestsSaves !== undefined && permission("save", phone.requestsSaves === true, Boolean(phone.readsShelf))}
            </div>}
          />;
        })}
        {phones.length === 0 && <SettingRow label={data ? "登録した携帯はまだありません" : unknown} description={data ? "「携帯を追加」で出るQRコードを携帯で読み取ると、ライブラリを読めます" : undefined} />}
      </SettingsGroup>

      <SettingsGroup title="設定">
        <SettingRow
          label="自動で同期"
          descriptionId="server-auto-send"
          description={`ライブラリの変更が止まって${autoSendQuietMinutes()}分後に同期します`}
          control={<Switch aria-label="自動で同期" aria-describedby="server-auto-send" checked={status.autoSend} disabled={pending} onChange={(event) => { const enabled = event.currentTarget.checked; void perform(() => serverSetAutoSend(enabled)); }} />}
        />
        {data?.updates && <ServerUpdatesSwitch updates={data.updates} disabled={pending || offline} perform={perform} />}
        {data?.updatesOutdated && <SettingRow label="サーバーで作品を自動保存する" description="サーバーを新しいバージョンに更新すると、ここで設定できます。今の設定のまま動いています" />}
        <SettingRow
          label="サーバーの知らせを受け取る"
          descriptionId="server-notices"
          description={<>
            新しい作品を保存したときと、サーバーに問題が起きたときに、piepを開いている間この PC に通知します
            {unreachedHosts.length > 0 && <span className="settings-range settings-error" role="status">サーバーからの通知が届いていません（{unreachedHosts.join("、")}）。通知の設定を確かめてください</span>}
          </>}
          control={<Switch aria-label="サーバーの知らせを受け取る" aria-describedby="server-notices" checked={status.notices} disabled={pending} onChange={(event) => { const enabled = event.currentTarget.checked; void perform(() => serverSetNotices(enabled)); }} />}
        />
        <SettingRow
          label="サーバーのライブラリ"
          description="携帯で読める作品です"
          control={<span className="settings-value">{!data ? unknown : data.shelf === null ? "まだ同期していません" : `${formatNumber(Number(data.shelf.works))}作品`}</span>}
        />
        <SettingRow
          label="アドレス"
          description={<span className="settings-path">{remote?.url}</span>}
          control={<CopyValue value={remote?.url ?? ""} label="アドレスをコピー" />}
        />
      </SettingsGroup>

      <Modal opened={adding} onClose={() => setAdding(false)} title="携帯を追加" centered>
        <AddPhoneSteps devices={remoteDevices.data ?? []} ready={remoteDevices.isSuccess} onClose={() => setAdding(false)} />
      </Modal>
    </>
  );
}

function ExternalLink({ url, children }: { url: string; children: ReactNode }) {
  return <Button variant="default" rightSection={<Icons.externalLink size={IconSize.menu} />} onClick={() => void openExternalUrl(url)}>{children}</Button>;
}

const SERVER_FEATURES = [
  ["携帯で読む", "ライブラリを検索して読み、読書位置を合わせます"],
  ["自動保存", "PC の電源を切っていても、新作と改稿を保存します"],
  ["バックアップ", "ライブラリを毎日バックアップします"],
] as const;

function ConnectRemoteCard({ status, pending, active, perform, problem, readOnly }: CardProps & { readOnly: boolean }) {
  const [text, setText] = useState("");
  const settingsUnreadable = status.connectionIssue === "settingsUnreadable";
  const head = problem ? { tone: "bad" as const, status: "接続できませんでした", sub: problem }
    : settingsUnreadable ? { tone: "bad" as const, status: "保存した接続設定を読み込めませんでした。サーバーを登録し直してください。" }
      : readOnly ? { status: "サーバーの操作はデスクトップアプリで利用できます" }
        : { tone: "info" as const, status: "サーバーを用意すると、外出先の携帯でライブラリを読めます" };
  return <>
    <SettingsHead beta title="サーバー" {...head} />
    <section className="settings-group settings-steps" aria-label="サーバーに接続">
      <div className="settings-step">
        <span className="settings-step__number" aria-hidden>1</span>
        <div className="settings-step__body">
          <h2>サーバーを入れる</h2>
          <p>いつも動いている PC に piep-server を入れます。この PC でも使えます。</p>
          <div className="settings-step__actions">
            <ExternalLink url={SERVER_GUIDE_URL}>導入の手順</ExternalLink>
            <ExternalLink url={RELEASES_URL}>ダウンロード</ExternalLink>
          </div>
        </div>
      </div>
      <div className="settings-step">
        <span className="settings-step__number" aria-hidden>2</span>
        <div className="settings-step__body">
          <h2>登録文字列を貼り付ける</h2>
          <p>導入の最後に表示されます。一度だけ使えます。</p>
          <Textarea disabled={readOnly} aria-label="管理者用の登録文字列" placeholder="登録文字列を貼り付け" autosize minRows={2} maxRows={5} value={text} onChange={(event) => setText(event.currentTarget.value)} />
          <div className="settings-step__actions">
            <Button disabled={readOnly || !text.trim() || pending} loading={active === "connect"} onClick={() => void perform(async () => { const next = await serverConnectRemote(text); setText(""); return next; }, "connect")}>接続</Button>
          </div>
        </div>
      </div>
    </section>
    <SettingsGroup title="サーバーでできること" bare>
      <dl className="settings-features">{SERVER_FEATURES.map(([name, text]) => <div key={name}><dt>{name}</dt><dd>{text}</dd></div>)}</dl>
    </SettingsGroup>
  </>;
}

/** QR は一度に一つだけ出す。カメラが別の QR を拾わないようにするため。 */
function QrImage({ value, label }: { value: string; label: string }) {
  return (
    <div style={{ alignSelf: "center", padding: 16, background: "#fff", borderRadius: 8, lineHeight: 0 }}>
      <QRCodeSVG value={value} size={264} level="M" aria-label={label} />
    </div>
  );
}

function AddPhoneSteps({ devices, ready, onClose }: { devices: ServerDevice[]; ready: boolean; onClose: () => void }) {
  // 開いた時点の一覧を覚えておき、増えた 1 台を「登録しました」と知らせる。
  const [known, setKnown] = useState<Set<string> | null>(() => (ready ? new Set(devices.map((device) => device.id)) : null));
  useEffect(() => {
    if (ready && known === null) setKnown(new Set(devices.map((device) => device.id)));
  }, [ready, known, devices]);
  const [step, setStep] = useState<"app" | "pairing">("app");
  const [pairing, setPairing] = useState<ServerPairing | null>(null);
  const [issuing, setIssuing] = useState(false);
  const [expired, setExpired] = useState(false);
  const [problem, setProblem] = useState<{ title: string; detail?: string } | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!pairing) return;
    const timer = window.setTimeout(() => { setPairing(null); setExpired(true); }, pairing.expiresInSeconds * 1_000);
    return () => window.clearTimeout(timer);
  }, [pairing]);

  // 登録の鍵の有効期限は発行した時から進むので、登録の手順に入るまで発行しない。
  const issue = async () => {
    setIssuing(true);
    setProblem(null);
    setCopied(false);
    setExpired(false);
    try {
      setPairing(await serverCreateReaderPairing());
    } catch (error) {
      setProblem({ title: "QR を作成できませんでした", detail: errorMessage(error) });
    } finally {
      setIssuing(false);
    }
  };

  const added = known ? devices.find((device) => !known.has(device.id)) : undefined;
  if (added) {
    return (
      <Stack gap="md">
        <Text size="sm">「{added.name || "Android 端末"}」を登録しました。</Text>
        <Group justify="flex-end"><Button onClick={onClose}>閉じる</Button></Group>
      </Stack>
    );
  }
  if (step === "app") {
    return (
      <Stack gap="md">
        <Text fw={600} size="sm">手順 1 / 2　アプリを入れる</Text>
        <Text size="sm">携帯のカメラでこの QR を読むと、Android 版の配布ページが開きます。APK をダウンロードして入れてください。</Text>
        <QrImage value={RELEASES_URL} label="Android 版の配布ページ" />
        <Text size="xs" c="dimmed">すでに入っている場合は、そのまま次へ進んでください。</Text>
        <Group justify="flex-end">
          <Button onClick={() => { setStep("pairing"); if (!pairing) void issue(); }}>次へ</Button>
        </Group>
      </Stack>
    );
  }
  return (
    <Stack gap="md">
      <Text fw={600} size="sm">手順 2 / 2　サーバーに登録する</Text>
      <Text size="sm">携帯のアプリを開き、「設定 → サーバーとの接続 → QR を読む」でこの QR を読み取ってください。</Text>
      {problem && <Alert color="red" title={problem.title}>{problem.detail}</Alert>}
      {pairing ? (
        <>
          <QrImage value={pairing.payload} label="登録用の QR" />
          <Text size="xs" c="dimmed">{Math.round(pairing.expiresInSeconds / 60)}分間有効で、一度だけ使えます。</Text>
          <Group gap="xs" justify="flex-end">
            <Button
              variant="default"
              onClick={() => void navigator.clipboard.writeText(pairing.payload).then(() => { setProblem(null); setCopied(true); }).catch(() => setProblem({ title: "登録文字列をコピーできませんでした" }))}
            >{copied ? "コピーしました" : "登録文字列をコピー"}</Button>
          </Group>
          <Text size="xs" c="dimmed">QR を読めないときは、コピーした文字列を携帯に貼り付けてください。この文字列を知っている人はライブラリを読めるので、人に見せないでください。</Text>
        </>
      ) : (
        <>
          {expired && <Text size="sm" c="dimmed">QR の有効期限が切れました。</Text>}
          {(expired || problem) && <Group justify="flex-end"><Button variant="default" loading={issuing} onClick={() => void issue()}>QR を作り直す</Button></Group>}
          {issuing && !expired && !problem && <Text size="sm" c="dimmed">QR を作成しています</Text>}
        </>
      )}
      <Group justify="flex-end" gap="xs">
        <Button variant="default" onClick={() => setStep("app")}>戻る</Button>
        <Button variant="default" onClick={onClose}>閉じる</Button>
      </Group>
    </Stack>
  );
}
