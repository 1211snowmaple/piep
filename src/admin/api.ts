import type { MobileSaveRequest } from "@shared/mobileApi";
/** 管理画面が話す API。同じ口の `/api/admin/*` だけを読む。 */

import type { ServerBackup, ServerBackupList, ServerBackupSettings } from "@/lib/serverBackup";
import type { ServerSavedWork, ServerUpdateCheck, ServerUpdates, ServerUpdateSettings, ServerUpdateSourceKey } from "@/lib/serverUpdates";

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
  }
}

let lastAction = Date.now();
if (typeof window !== "undefined") {
  for (const name of ["pointerdown", "keydown"]) {
    window.addEventListener(name, () => { lastAction = Date.now(); }, { passive: true, capture: true });
  }
}
/** 操作がない間の読み直しは、操作として数えない。放置した画面でログインを保たないため。 */
const ACTIVE_WINDOW_MS = 60_000;

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method === "GET" && Date.now() - lastAction > ACTIVE_WINDOW_MS) headers["X-Piep-Background"] = "1";
  const response = await fetch(path, {
    method,
    headers,
    credentials: "same-origin",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    let parsed: { code?: string; message?: string; retryAfterSeconds?: number } = {};
    try {
      parsed = await response.json();
    } catch {
      // 本文が JSON でなければ、状態コードだけで伝える。
    }
    throw new ApiFailure(response.status, parsed.code ?? "unknown", parsed.message ?? "処理できませんでした", parsed.retryAfterSeconds ?? null);
  }
  if (response.status === 204 || response.status === 202) return undefined as T;
  return response.json() as Promise<T>;
}

const get = <T>(path: string) => request<T>("GET", path);
const post = <T>(path: string, body?: unknown) => request<T>("POST", path, body);
const put = <T>(path: string, body: unknown) => request<T>("PUT", path, body);

export type UpdatePhase =
  | { state: "idle" | "checking" }
  | { state: "waiting" | "applying"; version: string };

export interface UpdateStatus {
  auto: boolean;
  window: string;
  phase: UpdatePhase;
  latest: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  lastAppliedAt: string | null;
  skipped: string[];
  previous: string | null;
}

export interface Device {
  id: string;
  name: string;
  role: "reader" | "admin";
  createdAt: string;
  lastSeenAt: string | null;
  /** 棚を配っているときだけ返る。 */
  readsShelf?: boolean;
  requestsSaves?: boolean;
}

/** 棚の受け取りの進み具合。 */
export interface ShipmentStatus {
  state: "idle" | "receiving" | "paused" | "assembling" | "ready" | "failed";
  shipmentId: string | null;
  generation: string | null;
  works: number | null;
  /** 組み終えて立ち上げ直しを頼んだか（偽なら手で立ち上げ直すと切り替わる）。 */
  restarting: boolean | null;
  error: string | null;
}

export interface AdminStatus {
  version: string;
  apiVersion: number;
  /** 配っている棚。まだ受け取っていなければ null。 */
  shelf: { libraryId: string; syncEpoch: string; works: string } | null;
  /** 最後にライブラリを受け取って切り替えた時刻（UNIX 時刻のミリ秒）。 */
  syncedAt?: number | null;
  devices: Device[];
  shipment?: ShipmentStatus;
  /** まだ棚を配っていなければ null。 */
  backup?: ServerBackup | null;
  /** 通知の送り先ごとの様子。送り先が無ければ無い。 */
  notify?: { host: string; failed: boolean }[];
  updates?: ServerUpdates | null;
  publicUrl: string | null;
  /** 起動時に読み込んだ TLS 証明書。TLS が無効なら null。 */
  certificate: { expiresAt: string; source: "files" | "self-signed" } | null;
  update: UpdateStatus | null;
  serverName: string;
  startedAt: string;
  adminWeb: "available" | "public-only" | "disabled" | "none";
  /** 組み終えた棚が、次の起動で配られるのを待っているか。 */
  shelfPending?: boolean;
}

interface WebState {
  account: boolean;
  authenticated: boolean;
  serverName: string | null;
  username: string | null;
  sessionId: string | null;
}

export interface UpdateHistoryEntry {
  at: string;
  from: string | null;
  to: string;
  result: "applied" | "failed" | "rolled_back";
  downtimeSeconds: number | null;
  reason: string | null;
}

export interface AuditEntry {
  id: number;
  at: number;
  kind: string;
  action: string;
  actor: string;
  ip: string | null;
  ok: boolean;
  detail: string | null;
}

export interface AdminSession {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  recentAuthAt: number | null;
  ip: string | null;
  label: string | null;
}

export interface RecentWork {
  id: string;
  source: string;
  sourceId: string;
  title: string;
  author: string;
  hasCover: boolean;
  /** UNIX 時刻のミリ秒。 */
  savedAt: number;
}

export type NotifyKind = "ntfy" | "uptime-kuma" | "json";
export type NotifyEvent = "sync_applied" | "sync_failed" | "backup_finished" | "backup_failed" | "check_finished" | "check_failed" | "auth_expired" | "works_saved" | "save_finished" | "save_failed" | "disk_low" | "self_updated" | "self_update_failed" | "server_started" | "server_down";

/** 外への通知の送り先。URL は返らない。 */
export interface NotifyTarget {
  id: string;
  kind: NotifyKind;
  host: string;
  /** null なら問題だけ。 */
  events: NotifyEvent[] | null;
  heartbeatMinutes: number | null;
  /** 最後の通知が届かなかった。 */
  failed: boolean;
}

/** 送り先の追加と変更。変えないURLは null。 */
export type NotifyChange = Pick<NotifyTarget, "kind" | "events" | "heartbeatMinutes"> & { url: string | null };

/** 携帯から頼まれた保存の一つ。 */
export interface AdminSave extends MobileSaveRequest {
  device: string;
  /** 登録を解除した端末なら null。 */
  deviceName: string | null;
}

/** 更新監視の相手一つ。オフにした相手も返る。 */
export interface AdminWatch {
  kind: "author" | "series";
  source: string;
  sourceKey: string;
  name: string;
  watching: boolean;
  /** UNIX 時刻のミリ秒。 */
  checkedAt: number | null;
  foundAt: number | null;
  /** 続けて失敗した回数。 */
  errors: number;
}

export interface Storage {
  contentBytes: number;
  databaseBytes: number;
  indexBytes: number;
  freeBytes: number | null;
}

export type TlsMode = "none" | "self-signed" | "files";

export interface Connection {
  listen: string;
  adminListen: string | null;
  publicUrl: string | null;
  /** 公開の口しかないときに、管理画面だけを出すこの機械の中の口。 */
  localAdmin: string | null;
  tls: TlsMode;
}

/** 動いている設定と、server.toml に書いてある設定。違えば再起動で切り替わる。 */
export interface ConnectionState {
  running: Connection;
  saved: Connection | null;
  problem: string | null;
  /** 管理画面から立ち上げ直せるか。見張り役の下で動いているときだけ。 */
  restartable: boolean;
  /** 管理の口を分けずに公開の URL を使うとき、管理画面を出すこの機械の中の口。 */
  localAdminAddress: string;
}

export interface ConnectionChange {
  listen: string;
  adminListen: string | null;
  publicUrl: string;
  tls: TlsMode;
  cert: string | null;
  key: string | null;
}

export interface Pairing {
  payload: string;
  expiresInSeconds: number;
}

export type TicketKind = "login" | "setup";

export const adminApi = {
  webState: () => get<WebState>("/api/admin/web/state"),
  login: (username: string, password: string) => post<unknown>("/api/admin/web/login", { username, password }),
  ticketInfo: (ticket: string) => post<{ kind: TicketKind; username: string | null }>("/api/admin/web/ticket-info", { ticket }),
  useTicket: (ticket: string) => post<unknown>("/api/admin/web/ticket", { ticket }),
  setup: (ticket: string, username: string | null, password: string) => post<unknown>("/api/admin/web/setup", { ticket, username, password }),
  logout: () => post<void>("/api/admin/web/logout"),
  reauth: (password: string) => post<void>("/api/admin/web/reauth", { password }),
  disableWeb: () => post<void>("/api/admin/web/disable"),
  status: () => get<AdminStatus>("/api/admin/status"),
  checkUpdate: () => post<UpdateStatus>("/api/admin/update/check"),
  applyUpdate: () => post<unknown>("/api/admin/update"),
  retrySkipped: () => post<void>("/api/admin/update/retry"),
  rollback: () => post<{ version: string }>("/api/admin/update/rollback"),
  updateHistory: () => get<UpdateHistoryEntry[]>("/api/admin/update/history"),
  setUpdateSettings: (auto: boolean, window: string) => put<unknown>("/api/admin/settings/update", { auto, window }),
  setBackupSettings: (settings: ServerBackupSettings) => put<void>("/api/admin/settings/backup", settings),
  backUp: () => post<unknown>("/api/admin/backup"),
  cancelBackUp: () => post<void>("/api/admin/backup/cancel"),
  backups: () => get<ServerBackupList>("/api/admin/backups"),
  removeBackup: (name: string) => request<void>("DELETE", `/api/admin/backups/${encodeURIComponent(name)}`),
  setBackupFolder: (folder: string | null) => put<void>("/api/admin/settings/backup-folder", { folder }),
  setUpdates: (settings: ServerUpdateSettings) => put<void>("/api/admin/settings/updates", settings),
  runUpdates: (source: ServerUpdateSourceKey | null) => post<void>("/api/admin/updates/run", { source }),
  cancelUpdates: () => post<void>("/api/admin/updates/cancel"),
  removeCredentials: (source: ServerUpdateSourceKey) => request<void>("DELETE", `/api/admin/credentials/${source}`),
  notify: () => get<NotifyTarget[]>("/api/admin/notify"),
  addNotify: (change: NotifyChange) => post<void>("/api/admin/notify", change),
  changeNotify: (id: string, change: NotifyChange) => put<void>(`/api/admin/notify/${id}`, change),
  removeNotify: (id: string) => request<void>("DELETE", `/api/admin/notify/${id}`),
  testNotify: (id: string) => post<void>(`/api/admin/notify/${id}/test`),
  saves: () => get<AdminSave[]>("/api/admin/saves"),
  retrySave: ({ device, requestId }: Pick<AdminSave, "device" | "requestId">) => post<void>("/api/admin/saves/retry", { device, requestId }),
  withdrawSave: ({ device, requestId }: Pick<AdminSave, "device" | "requestId">) => post<void>("/api/admin/saves/withdraw", { device, requestId }),
  watches: () => get<AdminWatch[]>("/api/admin/watches"),
  setWatch: (watch: Pick<AdminWatch, "kind" | "source" | "sourceKey" | "watching">) => put<void>("/api/admin/watches", watch),
  checks: () => get<ServerUpdateCheck[]>("/api/admin/updates/checks"),
  checkWorks: (id: string) => get<ServerSavedWork[]>(`/api/admin/updates/checks/${encodeURIComponent(id)}/works`),
  recentWorks: () => get<RecentWork[]>("/api/admin/works/recent"),
  setServerName: (name: string) => put<void>("/api/admin/settings/server-name", { name }),
  changePassword: (password: string) => put<void>("/api/admin/password", { password }),
  sessions: () => get<{ sessions: AdminSession[]; currentId: string | null }>("/api/admin/sessions"),
  endSession: (id: string) => request<void>("DELETE", `/api/admin/sessions/${encodeURIComponent(id)}`),
  renameDevice: (id: string, name: string) => put<void>(`/api/admin/devices/${encodeURIComponent(id)}`, { name }),
  allowReading: (id: string, read: boolean) => put<void>(`/api/admin/devices/${encodeURIComponent(id)}/shelf`, { read }),
  allowSaves: (id: string, allow: boolean) => put<void>(`/api/admin/devices/${encodeURIComponent(id)}/saves`, { allow }),
  revokeDevice: (id: string) => request<void>("DELETE", `/api/admin/devices/${encodeURIComponent(id)}`),
  addReader: (url: string) => post<Pairing>("/api/admin/pairings", { url }),
  replaceAdmin: (url: string) => post<Pairing>("/api/admin/pairings", { url, role: "admin" }),
  storage: () => get<Storage>("/api/admin/storage"),
  connection: () => get<ConnectionState>("/api/admin/connection"),
  saveConnection: (change: ConnectionChange) => put<ConnectionState>("/api/admin/connection", change),
  restart: () => post<void>("/api/admin/restart"),
  audit: (kind: string | null, onlyFailures: boolean, before: number | null) => {
    const query = new URLSearchParams();
    if (kind) query.set("kind", kind);
    if (onlyFailures) query.set("ok", "false");
    if (before !== null) query.set("before", String(before));
    const text = query.toString();
    return get<AuditEntry[]>(`/api/admin/audit${text ? `?${text}` : ""}`);
  },
};

export function failureMessage(error: unknown): string {
  if (error instanceof ApiFailure) return error.message;
  return "サーバーに届きませんでした";
}
