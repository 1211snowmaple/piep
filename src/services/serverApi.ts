import type { ServerUpdates, ServerUpdateSettings } from "@/lib/serverUpdates";
import { getIpc } from "./ipc";
import { invoke } from "@tauri-apps/api/core";
import type { ServerBackup } from "@/lib/serverBackup";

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
  updates?: ServerUpdates;
  /** 自動保存の様子を、この版では読めない形で返す古いサーバー。 */
  updatesOutdated?: boolean;
  /** 棚を配っているサーバーにだけある。 */
  backup?: ServerBackup;
  /** 通知の送り先。設定が無ければ届かない。 */
  notify?: { host: string; failed: boolean }[];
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
export const serverSetRemoteUpdates = (settings: ServerUpdateSettings) =>
  invoke<void>("server_set_remote_updates", { settings });
/** 予定を待たずに、取得元の新作をサーバーに確かめてもらう。 */
export const serverRunRemoteUpdates = (source: string) => invoke<void>("server_run_remote_updates", { source });
/** 配信中のライブラリのバックアップを、サーバーに今すぐ作ってもらう。 */
export const serverBackUpRemote = () => invoke<void>("server_back_up_remote");
/**
 * サーバーの版はデスクトップ版と別々に上がるので、いつも少しの間ずれる。
 * 取得元ごとの様子（`sources`）が無い 0.49 までの返事を、読める物として画面へ渡さない。
 */
export const serverRemoteStatus = async (): Promise<RemoteServerStatus> => {
  const status = await invoke<RemoteServerStatus>("server_remote_status");
  return status.updates && !Array.isArray(status.updates.sources) ? { ...status, updates: undefined, updatesOutdated: true } : status;
};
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
