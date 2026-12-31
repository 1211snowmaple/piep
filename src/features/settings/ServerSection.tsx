import { useEffect, useState, type ReactNode } from "react";
import { ActionIcon, Alert, Anchor, Button, Code, Group, Loader, Menu, Modal, Progress, Stack, Switch, Text, Textarea, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { QRCodeSVG } from "qrcode.react";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { autoSendQuietMinutes } from "@/lib/advancedSettings";
import { errorMessage, formatNumber } from "@/lib/format";
import { Icons, IconSize, type LucideIcon } from "@/lib/icons";
import { isNewer, relativeTime, windowLabel } from "@/lib/serverFormat";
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
import "@/styles/server.css";
import { SectionIntro } from "./SectionIntro";
import { ServerBackupCard } from "./ServerBackupCard";
import { ServerUpdatesCard } from "./ServerUpdatesCard";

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
  prepare: "送信の準備をしています",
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
  return minutes <= 1 ? "この段階はあと 1 分以内の見込み" : `この段階はあと約 ${formatNumber(minutes)} 分`;
}

type Perform = (action: () => Promise<DesktopServerStatus | void>, name?: string) => Promise<void>;

interface CardProps {
  status: DesktopServerStatus;
  /** 何かの操作が走っている間は、ほかの操作を止める。 */
  pending: boolean;
  /** 走っている操作の名前。そのボタンだけ回す。 */
  active: string | null;
  perform: Perform;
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
  const cardProps = data && { status: data, pending, active, perform };
  return (
    <div className="sv">
      <SectionIntro
        beta
        title="サーバー"
        description="外出先の携帯から、ライブラリを検索して読めるようにします。"
      />
      <div className="sv-stack" style={{ marginTop: 16 }}>
        {!runtime && <Alert color="piep">サーバーの操作はデスクトップアプリで利用できます。</Alert>}
        {problem && <Alert color="red" title="操作できませんでした" withCloseButton onClose={() => setProblem(null)}>{problem}</Alert>}
        {status.error && <Alert color="red" title="サーバーの状態を確認できません">{errorMessage(status.error)}</Alert>}
        {cardProps && (cardProps.status.remote
          ? <ConnectedRemote {...cardProps} />
          : <ConnectRemoteCard {...cardProps} readOnly={!runtime} />)}
      </div>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <Text size="sm" c="dimmed">{label}</Text>
      <Text size="sm" component="div" style={{ minWidth: 0, overflowWrap: "anywhere" }}>{children}</Text>
    </>
  );
}

function CopyValue({ value, label, children }: { value: string; label: string; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <Group gap={2} wrap="nowrap" align="center">
      <span style={{ overflowWrap: "anywhere", minWidth: 0 }}>{children}</span>
      <Tooltip label={copied ? "コピーしました" : label}>
        <ActionIcon
          variant="subtle"
          color="gray"
          size="sm"
          className="button-plain"
          aria-label={label}
          onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true)).catch(() => undefined)}
        >
          <Icons.copy size={IconSize.menu} />
        </ActionIcon>
      </Tooltip>
    </Group>
  );
}

function Tile({ icon: Icon, title, description, next, disabled, busy, onClick }: { icon: LucideIcon; title: string; description: string; next?: boolean; disabled?: boolean; busy?: boolean; onClick: () => void }) {
  return (
    <button type="button" className="sv-card sv-tile" data-next={next || undefined} disabled={disabled} onClick={onClick}>
      <span className="sv-icon">{busy ? <Loader size={16} color="currentColor" /> : <Icon size={18} strokeWidth={1.9} aria-hidden />}</span>
      <span className="sv-tile-body">
        <span className="sv-title">{title}</span>
        <span className="sv-desc">{description}</span>
      </span>
    </button>
  );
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
      summary: `サーバーが止まっているか、ネットワークに届いていません。${details ? `下は ${relativeTime(checkedAt)} の内容です。` : ""}`,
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
  if (update.latest && update.lastCheckedAt) return `${details.version}・最新・${relativeTime(update.lastCheckedAt)}に確認`;
  return `${details.version}・まだ確認していません`;
}

function phonesFact(phones: ServerDevice[]): string {
  if (phones.length === 0) return "まだありません";
  const latest = phones.map((phone) => phone.lastSeenAt).filter((seen): seen is string => Boolean(seen)).sort().pop();
  return `${phones.length} 台・${latest ? `最後の接続 ${relativeTime(latest)}` : "まだ接続していません"}`;
}

function Reconnect({ pending, active, perform }: Pick<CardProps, "pending" | "active" | "perform">) {
  const [text, setText] = useState("");
  return (
    <Stack gap="xs" mt="md">
      <Text size="sm">サーバーで <Code>piep-server admin-pair --replace</Code> を実行し、表示された登録文字列を貼り付けてください。</Text>
      <Textarea aria-label="新しい登録文字列" placeholder="登録文字列を貼り付け" autosize minRows={2} maxRows={5} value={text} onChange={(event) => setText(event.currentTarget.value)} />
      <Group justify="flex-end">
        <Button size="xs" disabled={!text.trim() || pending} loading={active === "reconnect"} onClick={() => void perform(async () => { const next = await serverConnectRemote(text); setText(""); return next; }, "reconnect")}>登録し直す</Button>
      </Group>
    </Stack>
  );
}

function ConnectedRemote(props: CardProps) {
  const { status, pending, active, perform } = props;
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
  // 棚を配っているサーバーだけ、携帯ごとに棚を読む許可を付け外しできる。
  const shelfPhones = phones.filter((phone) => phone.readsShelf !== undefined);
  const savePhones = phones.filter((phone) => phone.requestsSaves !== undefined);
  const next = offline ? null : nextAction(data, phones.length);
  const update = data?.update;
  const fresh = data ? hasNewVersion(data) : false;
  const applying = update?.phase.state === "applying";
  const fraction = send.bytesTotal > 0 ? Math.min(100, Math.floor((send.bytesDone / send.bytesTotal) * 100)) : 0;
  const sendTitle = send.phase === "upload" ? `送っています ${fraction}%` : send.message ?? SEND_PHASE[send.phase] ?? "送っています";
  const checkingParts = send.phase === "manifest" && send.filesTotal > 0;
  const transferProgress = send.phase === "upload" ? fraction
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
  const waitTime = wait && (wait.seconds < 60 ? "あと1分以内の見込み" : `あと約 ${Math.ceil(wait.seconds / 60)} 分`);
  let shelfProgress = data?.shelf ? "公開済み" : "サーバーの状態を確認しています";
  if (send.running) shelfProgress = sendTitle;
  else if (offline) shelfProgress = "サーバーに接続できません";
  else if (data?.shelfPending) shelfProgress = data.shipment?.restarting
    ? "再起動して新しいライブラリを公開するのを待っています"
    : "送ったライブラリは、サーバーを再起動すると読めるようになります。";
  else if (data?.shipment?.state === "assembling") shelfProgress = SEND_PHASE.assemble;
  else if (showWait) shelfProgress = `${wait.retry ? "送信の再試行" : "自動送信"}まで ${waitTime}`;
  else if (send.phase === "canceled") shelfProgress = "送信を中止しました。ライブラリを送ると再開します";
  else if (status.hasUnsentChanges) shelfProgress = status.autoSend
    ? "送信していない変更があります。自動送信を待っています"
    : "送信していない変更があります。ライブラリを送ると反映されます";
  else if (last.error) shelfProgress = "前回の送信は完了していません";
  else if (data?.shelf === null) shelfProgress = "ライブラリの初回送信を待っています";
  else if (data?.shelf?.searchReady === false) shelfProgress = "ライブラリは公開済みです。検索の準備はまだ完了していません";

  const notes = [
    data && isNewer(data.version, APP_VERSION) ? `サーバーの方が新しいバージョンです（${data.version}）。送れないときは、このアプリを更新してください。` : null,
    connectionError && !registrationLost && !connectionError.includes("接続できません") ? connectionError : null,
    lastError,
    received.error && received.error !== connectionError ? `サーバーで保存した作品を受け取れませんでした: ${received.error}` : null,
    received.conflicts > 0 ? `サーバーで保存した作品のうち ${formatNumber(received.conflicts)} 件は、この PC でも別の版を保存していたので、この PC の版を残しました。` : null,
    update?.lastError ? `更新できませんでした: ${update.lastError}` : null,
  ].filter((note): note is string => Boolean(note));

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

  return (
    <>
      <section className="sv-card sv-status" aria-label="サーバーの状況">
        <div className="sv-top">
          <div>
            <Group gap={10} wrap="nowrap">
              <span className="sv-dot" data-tone={view.tone} aria-hidden />
              <div className="sv-head">{view.headline}</div>
            </Group>
            {view.summary && <Text size="sm" c="dimmed" mt={6}>{view.summary}</Text>}
          </div>
          {offline && !registrationLost && !applying && (
            <Button size="xs" variant="default" style={{ flex: "none" }} loading={details.isFetching} onClick={() => void details.refetch()}>もう一度確認</Button>
          )}
        </div>
        {registrationLost && <Reconnect pending={pending} active={active} perform={perform} />}
        <div className="sv-facts">
          <Fact label="サーバー">{name}</Fact>
          <Fact label="URL"><CopyValue value={remote?.url ?? ""} label="URL をコピー">{remote?.url}</CopyValue></Fact>
          <Fact label="バージョン">{versionFact(data, offline)}</Fact>
          <Fact label="配信中のライブラリ">
            {!data ? (offline ? "読めませんでした" : "確認しています") : data.shelf === null ? "まだ送っていません" : `${formatNumber(Number(data.shelf.works))} 作品`}
          </Fact>
          <Fact label="反映状況"><span role="status">{shelfProgress}</span>{sendStage && <Text span size="sm" c="dimmed">（{sendStage}）</Text>}</Fact>
          <Fact label="前回の反映">{publishedAt ? relativeTime(publishedAt) : "記録なし"}</Fact>
          <Fact label="携帯">{data ? phonesFact(phones) : offline ? "読めませんでした" : "確認しています"}</Fact>
          {update && (
            <Fact label="本体の自動更新">
              {update.auto ? (update.window ? windowLabel(update.window) : "入") : "切"}
            </Fact>
          )}
        </div>
        {shelfPhones.length > 0 && (
          <Stack gap={6} mt="md" role="group" aria-label="ライブラリを読める携帯">
            <Text size="sm" fw={650}>ライブラリを読める携帯</Text>
            {shelfPhones.map((phone) => (
              <Switch
                key={phone.id}
                size="sm"
                label={phone.name}
                checked={phone.readsShelf === true}
                disabled={pending || offline}
                onChange={(event) => {
                  const read = event.currentTarget.checked;
                  void perform(async () => { await serverSetRemoteShelfReader(phone.id, read); await refetchDetails(); });
                }}
              />
            ))}
          </Stack>
        )}
        {savePhones.length > 0 && (
          <Stack gap={6} mt="md" role="group" aria-label="作品の保存を頼める携帯">
            <div>
              <Text size="sm" fw={650}>作品の保存を頼める携帯</Text>
              <Text size="xs" c="dimmed">携帯から作品の URL を送ると、サーバーが保存します。ライブラリを読める携帯で使えます。</Text>
            </div>
            {savePhones.map((phone) => (
              <Switch
                key={phone.id}
                size="sm"
                label={phone.name}
                checked={phone.requestsSaves === true}
                disabled={pending || offline || !phone.readsShelf}
                onChange={(event) => {
                  const allow = event.currentTarget.checked;
                  void perform(async () => { await serverSetRemoteSaveRequests(phone.id, allow); await refetchDetails(); });
                }}
              />
            ))}
          </Stack>
        )}
        {notes.length > 0 && (
          <Stack gap={4} mt="md">
            {notes.map((note) => <Text key={note} size="sm" style={{ overflowWrap: "anywhere" }}>{note}</Text>)}
          </Stack>
        )}
      </section>

      <div className="sv-tiles">
        {send.running ? (
          <div className="sv-card sv-tile">
            <span className="sv-icon"><Icons.send size={IconSize.nav} strokeWidth={1.9} aria-hidden /></span>
            <span className="sv-tile-body">
              <span className="sv-title">ライブラリの同期</span>
              <span className="sv-desc">{transferProgress === null ? "公開は最後にまとめて行います" : `${checkingParts ? "照合済み " : ""}${formatNumber(send.filesDone)} / ${formatNumber(send.filesTotal)} 部分`}</span>
              <span className="sv-tile-progress">
                {transferProgress !== null && <Progress size="sm" value={transferProgress} style={{ flex: 1 }} aria-label={checkingParts ? "差分の照合の進み具合" : "転送の進み具合"} />}
                <Tooltip label="送り終えた分はサーバーに残り、次回はその続きから送ります">
                  <DangerButton size="compact-xs" onClick={() => void perform(serverSendStop)}>中止</DangerButton>
                </Tooltip>
              </span>
            </span>
          </div>
        ) : (
          <Tile icon={Icons.send} title="ライブラリを送る" description="この PC の変更をサーバーへ送ります" next={next === "send"} disabled={pending || offline} busy={active === "send"} onClick={() => void perform(serverSendNow, "send")} />
        )}
        <Tile
          icon={Icons.updates}
          title={applying ? "本体を更新しています" : fresh ? `${update?.latest} に更新` : "本体の更新を確認"}
          description={applying || fresh ? "数十秒ほど止まります" : update === null ? "このサーバーは自分では更新しません" : "サーバーの新しいバージョンを確認します"}
          next={next === "update"}
          disabled={pending || offline || applying || update === null}
          busy={active === "update" || applying}
          onClick={checkOrUpdate}
        />
        <Tile icon={Icons.phone} title="携帯を追加" description="QR を読むと登録できます" next={next === "phone"} disabled={pending || offline} onClick={() => setAdding(true)} />
      </div>

      <div className="sv-card sv-bar">
        <Switch
          label="自動で送る"
          description={`ライブラリの変更が止まって ${autoSendQuietMinutes()} 分後に送ります`}
          checked={status.autoSend}
          disabled={pending}
          onChange={(event) => { const enabled = event.currentTarget.checked; void perform(() => serverSetAutoSend(enabled)); }}
        />
        <Group gap={8} wrap="nowrap" style={{ flex: "none" }}>
          <Button size="xs" variant="default" disabled={pending || offline || !data?.adminWeb} loading={active === "admin"} rightSection={<Icons.externalLink size={IconSize.menu} />} onClick={openAdmin}>管理画面を開く</Button>
          <Menu position="bottom-end" width={240}>
            <Menu.Target><ActionIcon size={30} variant="default" aria-label="その他"><Icons.more size={IconSize.menu} /></ActionIcon></Menu.Target>
            <Menu.Dropdown>
              <Menu.Item color="red" disabled={pending} onClick={confirmDisconnect}>この PC との接続を解除</Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </Group>
      </div>

      <div className="sv-card sv-bar">
        <Switch
          label="サーバーの知らせを受け取る"
          description="新しい作品を保存したときと、サーバーに問題が起きたときに、piep を開いている間 PC の通知でお知らせします"
          checked={status.notices}
          disabled={pending}
          onChange={(event) => { const enabled = event.currentTarget.checked; void perform(() => serverSetNotices(enabled)); }}
        />
      </div>

      {data?.updates && (
        <ServerUpdatesCard updates={data.updates} disabled={pending || offline} active={active} perform={perform} />
      )}
      {data?.backup && (
        <ServerBackupCard backup={data.backup} disabled={pending || offline} active={active} perform={perform} />
      )}
      {unreachedHosts.length > 0 && (
        <Text size="sm" c="red" role="status">サーバーからの通知が届いていません（{unreachedHosts.join("、")}）。通知の設定を確かめてください</Text>
      )}

      <Modal opened={adding} onClose={() => setAdding(false)} title="携帯を追加" centered>
        <AddPhoneSteps devices={remoteDevices.data ?? []} ready={remoteDevices.isSuccess} onClose={() => setAdding(false)} />
      </Modal>
    </>
  );
}

function ExternalLink({ url, children }: { url: string; children: ReactNode }) {
  return <Anchor size="sm" component="button" type="button" onClick={() => void openExternalUrl(url)}>{children}</Anchor>;
}

function ConnectRemoteCard({ status, pending, active, perform, readOnly }: CardProps & { readOnly: boolean }) {
  const [text, setText] = useState("");
  const settingsUnreadable = status.connectionIssue === "settingsUnreadable";
  return (
    <section className="sv-card sv-status" aria-label="サーバーに接続">
      <Stack gap="lg">
        <div className="sv-step">
          <span className="sv-step-number" aria-hidden>1</span>
          <div className="sv-step-body">
            <Text size="sm" fw={650}>サーバーを入れる</Text>
            <Text size="sm" c="dimmed" mt={2}>いつも動いている PC に piep-server を入れます。</Text>
            <Group gap="md" mt={6}>
              <ExternalLink url={SERVER_GUIDE_URL}>導入の手順</ExternalLink>
              <ExternalLink url={RELEASES_URL}>ダウンロード</ExternalLink>
            </Group>
          </div>
        </div>
        <div className="sv-step">
          <span className="sv-step-number" aria-hidden>2</span>
          <div className="sv-step-body">
            <Text size="sm" fw={650}>登録文字列を貼り付ける</Text>
            <Text size="sm" c={settingsUnreadable ? "red" : "dimmed"} mt={2} mb={8}>
              {settingsUnreadable
                ? "保存した接続設定を読み込めませんでした。サーバーを登録し直してください。"
                : "導入の最後に表示されます。一度だけ使えます。"}
            </Text>
            <Textarea disabled={readOnly} aria-label="管理者用の登録文字列" placeholder="登録文字列を貼り付け" autosize minRows={2} maxRows={5} value={text} onChange={(event) => setText(event.currentTarget.value)} />
            <Group justify="flex-end" mt="sm">
              <Button disabled={readOnly || !text.trim() || pending} loading={active === "connect"} onClick={() => void perform(async () => { const next = await serverConnectRemote(text); setText(""); return next; }, "connect")}>接続</Button>
            </Group>
          </div>
        </div>
      </Stack>
    </section>
  );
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
          <Text size="xs" c="dimmed">{Math.round(pairing.expiresInSeconds / 60)} 分間有効で、一度だけ使えます。</Text>
          <Group gap="xs">
            <Button
              size="xs"
              variant="default"
              onClick={() => void navigator.clipboard.writeText(pairing.payload).then(() => { setProblem(null); setCopied(true); }).catch(() => setProblem({ title: "登録文字列をコピーできませんでした" }))}
            >{copied ? "コピーしました" : "登録文字列をコピー"}</Button>
          </Group>
          <Text size="xs" c="dimmed">QR を読めないときは、コピーした文字列を携帯に貼り付けてください。この文字列を知っている人はライブラリを読めるので、人に見せないでください。</Text>
        </>
      ) : (
        <>
          {expired && <Text size="sm" c="dimmed">QR の有効期限が切れました。</Text>}
          {(expired || problem) && <Group><Button variant="default" loading={issuing} onClick={() => void issue()}>QR を作り直す</Button></Group>}
          {issuing && !expired && !problem && <Text size="sm" c="dimmed">QR を作成しています</Text>}
        </>
      )}
      <Group justify="space-between">
        <Button variant="subtle" onClick={() => setStep("app")}>戻る</Button>
        <Button variant="default" onClick={onClose}>閉じる</Button>
      </Group>
    </Stack>
  );
}
