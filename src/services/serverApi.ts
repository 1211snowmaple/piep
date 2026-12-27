import { getIpc } from "./ipc";
import { invoke } from "@tauri-apps/api/core";

export interface ServerDevice {
  id: string;
  name: string;
  role: "reader" | "admin";
  createdAt: string;
  lastSeenAt: string | null;
  /** 棚を配っているサーバーだけにある。この携帯が棚を読めるか。 */
  readsShelf?: boolean;
  /** この携帯から作品の保存を頼めるか。 */
  requestsSaves?: boolean;
}

interface RemoteServerInfo {
  url: string;
  fingerprint: string | null;
}

interface ServerSendProgress {
  running: boolean;
  phase: string;
  /** 今の段に入った時刻。 */
  phaseStartedAt: string | null;
  filesTotal: number;
  filesDone: number;
  bytesTotal: number;
  bytesDone: number;
  message: string | null;
}

interface ServerLastSend {
  finishedAt: string | null;
  publishedAt: string | null;
  works: number | null;
  filesAdded: number | null;
  error: string | null;
}

/** サーバーで保存した作品を、最後に受け取ったときの結果。 */
interface ServerLastReceived {
  at: string | null;
  saved: number;
  conflicts: number;
  error: string | null;
}

export interface DesktopServerStatus {
  remote: RemoteServerInfo | null;
  connectionIssue: "settingsUnreadable" | null;
  autoSend: boolean;
  hasUnsentChanges: boolean;
  autoSendWait: { seconds: number; retry: boolean } | null;
  send: ServerSendProgress;
  lastSend: ServerLastSend;
  lastReceived: ServerLastReceived;
  /** サーバーの知らせを受け取るか。 */
  notices: boolean;
}

export interface RemoteServerStatus {
  version: string;
  apiVersion: number;
  /** 配っている棚。まだ受け取っていなければ null。 */
  shelf: { libraryId: string; syncEpoch: string; works: string; searchReady?: boolean } | null;
  publicUrl: string | null;
  /** 自分で更新できるサーバーにだけある。 */
  update: RemoteServerUpdate | null;
  /** ここから下は 0.36 からある。 */
  serverName?: string;
  adminWeb?: "available" | "public-only" | "disabled" | "none";
  devices?: ServerDevice[];
  /** 送った棚を組み終えて、サーバーの次の起動で配るのを待っている。棚を受け取れるサーバーだけにある。 */
  shelfPending?: boolean;
  shipment?: { state: string; restarting?: boolean | null };
  updates?: RemoteServerUpdates;
  /** 棚を配っているサーバーにだけある。 */
  backup?: RemoteServerBackup;
  /** 通知の送り先。設定が無ければ届かない。 */
  notify?: { host: string; failed: boolean }[];
}

/** サーバーが作る、配信中のライブラリのバックアップ。 */
export interface RemoteServerBackup {
  /** 毎日始める時刻（`04:00`）。毎日は作らない設定なら null。 */
  time: string | null;
  running: boolean;
  lastAt: string | null;
  copies: number;
  failed: boolean;
  /** バックアップ後のコマンドの様子。設定が無いか、まだ動かしていなければ null。 */
  after: { state: "pending" } | { state: "exited"; code: number } | { state: "failed" } | null;
}

/** サーバーが行う、監視している作品の定期の確認と保存。 */
export interface RemoteServerUpdates {
  /** 配っている棚があり、入れられるか。 */
  available: boolean;
  enabled: boolean;
  /** 始める時刻（`03:00`）。 */
  time: string;
  /** 接続を預かっている取得元。 */
  credentials: string[];
  lastRun: {
    day: string;
    /** 取得元ごとの結果。 */
    runs: { source: string; status: string | null; processed: number; totals: number; saved: number; errors: number; held: number }[];
  } | null;
  /** 次に始める日。切っていれば null。 */
  nextDay: string | null;
}

interface RemoteServerUpdate {
  auto: boolean;
  phase: { state: "idle" | "checking" | "waiting" | "applying"; version?: string };
  latest: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  lastAppliedAt: string | null;
  /** ここから下は 0.36 からある。 */
  window?: string;
  skipped?: string[];
}

export interface ServerPairing {
  payload: string;
  expiresInSeconds: number;
}

export const serverStatus = () => getIpc().invoke<DesktopServerStatus>("server_status");
export const serverCreateReaderPairing = () => invoke<ServerPairing>("server_create_reader_pairing");
export const serverRemoteDevices = () => invoke<ServerDevice[]>("server_list_remote_devices");
/** 単独サーバーの携帯に、棚を読む許可を付け外しする。 */
export const serverSetRemoteShelfReader = (deviceId: string, read: boolean) =>
  invoke<void>("server_set_remote_shelf_reader", { deviceId, read });
/** 単独サーバーの携帯に、作品の保存を頼む許可を付け外しする。 */
export const serverSetRemoteSaveRequests = (deviceId: string, allow: boolean) =>
  invoke<void>("server_set_remote_save_requests", { deviceId, allow });
/** 取得元の接続を、サーバーに渡す・サーバーから消す。 */
export const serverSetRemoteCredentials = (source: string, share: boolean) =>
  invoke<void>("server_set_remote_credentials", { source, share });
export const serverSetRemoteUpdates = (enabled: boolean, time: string) =>
  invoke<void>("server_set_remote_updates", { enabled, time });
/** 配信中のライブラリのバックアップを、サーバーに今すぐ作ってもらう。 */
export const serverBackUpRemote = () => invoke<void>("server_back_up_remote");
export const serverRemoteStatus = () => invoke<RemoteServerStatus>("server_remote_status");
export const serverUpdateRemote = () => invoke<void>("server_update_remote");
export const serverCheckRemoteUpdate = () => invoke<unknown>("server_check_remote_update");
/** 管理画面へ入る、一度きりのリンクを作る。 */
export const serverAdminLink = () => invoke<string>("server_admin_link");
export const serverConnectRemote = (pairing: string) =>
  invoke<DesktopServerStatus>("server_connect_remote", { pairing });
export const serverDisconnectRemote = () => invoke<DesktopServerStatus>("server_disconnect_remote");
export const serverSetAutoSend = (enabled: boolean) =>
  invoke<DesktopServerStatus>("server_set_auto_send", { enabled });
export const serverSetNotices = (enabled: boolean) =>
  invoke<DesktopServerStatus>("server_set_notices", { enabled });
export const serverSendNow = () => invoke<DesktopServerStatus>("server_send_now");
export const serverSendStop = () => invoke<DesktopServerStatus>("server_send_stop");
