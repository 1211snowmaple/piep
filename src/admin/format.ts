import { formatBytes, formatFreshness } from "@shared/format";
import { backupProblems, type ServerBackupList } from "@/lib/serverBackup";
import { SERVER_UPDATE_SOURCES } from "@/lib/serverUpdates";
import type { AdminStatus, Connection, ShipmentStatus, Storage } from "./api";

export { isNewer, windowLabel } from "@/lib/serverFormat";

const two = (value: number) => String(value).padStart(2, "0");

function stampParts(at: Date) {
  return {
    year: at.getFullYear(),
    month: two(at.getMonth() + 1),
    day: two(at.getDate()),
    time: `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`,
  };
}

/** 記録の日時。並べたときに桁がそろうよう、秒まで同じ形で出す。年は、並べる中に今年でない物があれば全部に付ける。 */
export function stamp(at: Date, withYear: boolean): string {
  const { year, month, day, time } = stampParts(at);
  const date = `${month}/${day}`;
  return withYear ? `${year}/${date} ${time}` : `${date} ${time}`;
}

/** コピーする日時には、年とその日時の UTC オフセットを付ける。 */
export function stampWithOffset(at: Date): string {
  const { year, month, day, time } = stampParts(at);
  const offset = -at.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const minutes = Math.abs(offset);
  return `${year}-${month}-${day} ${time} ${sign}${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`;
}

export function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return "不明";
  return formatBytes(value);
}

/** `watches` は自動保存の中、`update-history` は設定の中の頁で、左の項目には出さない。 */
export type AdminPage = "overview" | "autosave" | "watches" | "library" | "devices" | "records" | "settings" | "update-history" | "account";

export function pageFromName(name: string): AdminPage | null {
  const pages: AdminPage[] = ["overview", "autosave", "watches", "library", "devices", "records", "settings", "update-history", "account"];
  return pages.includes(name as AdminPage) ? (name as AdminPage) : null;
}

const isOpen = (address: string) => !address.startsWith("127.") && !address.startsWith("[::1]") && !address.startsWith("localhost");
const isAnyAddress = (address: string) => address.startsWith("0.0.0.0:") || address.startsWith("[::]:");

/** 形の違うアドレスを、確認の窓やパスワードの前に知らせる。 */
export function addressProblem({ listen, adminListen, publicUrl, tls }: Connection): string | null {
  const isAddress = (address: string) => {
    const [, ip, port] = /^(\[[0-9a-fA-F:.]+\]|\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(address) ?? [];
    return ip !== undefined && (ip.startsWith("[") || ip.split(".").every((part) => Number(part) < 256)) && Number(port) > 0 && Number(port) < 65536;
  };
  if (!isAddress(listen)) return "携帯用のアドレスは、127.0.0.1:38777 のように「IPアドレス:番号」で入力してください";
  if (adminListen && !isAddress(adminListen)) return "管理画面用のアドレスは、127.0.0.1:38778 のように「IPアドレス:番号」で入力してください";
  const open = tls === "none" ? [listen, adminListen].find((address) => address && !/^(127\.|\[::1\])/.test(address)) : undefined;
  if (open) return `${open} で待ち受けるには HTTPS が要ります。127.0.0.1 にするか、証明書を選んでください`;
  if (publicUrl && !/^https:\/\/[^/\s]/i.test(publicUrl)) return "公開URLは https:// から入力してください";
  return null;
}

/** 管理画面を開く場所。出さない設定なら null。 */
export function adminPlace(connection: Connection): { url: string; thisMachineOnly: boolean; /** アドレスの所が言葉で、そのままでは開けない。 */ placeholder?: true } | null {
  const scheme = connection.tls === "none" ? "http" : "https";
  const at = (address: string) => isAnyAddress(address) ? `サーバーのPCのアドレス:${address.slice(address.lastIndexOf(":") + 1)}` : address;
  const placeholder = (address: string) => isAnyAddress(address) ? { placeholder: true as const } : {};
  if (connection.adminListen) {
    return { ...placeholder(connection.adminListen), url: `${scheme}://${at(connection.adminListen)}/admin/`, thisMachineOnly: !isOpen(connection.adminListen) };
  }
  if (!connection.publicUrl) {
    return { ...placeholder(connection.listen), url: `${scheme}://${at(connection.listen)}/admin/`, thisMachineOnly: !isOpen(connection.listen) };
  }
  if (connection.localAdmin) {
    return { url: `http://${connection.localAdmin}/admin/`, thisMachineOnly: true };
  }
  return null;
}

/** 危ない組み合わせと、その直し方。 */
export function connectionWarnings(connection: Connection): string[] {
  const warnings: string[] = [];
  if (connection.adminListen && isOpen(connection.adminListen)) {
    warnings.push(`管理画面のアドレス ${connection.adminListen} に、ほかの機器から届きます。信頼できる相手だけが接続できる範囲で使ってください。`);
  }
  if (!connection.adminListen && !connection.publicUrl && isOpen(connection.listen)) {
    warnings.push(`携帯用と管理用が同じアドレス ${connection.listen} で、ほかの機器から届きます。「管理画面のアドレスを分ける」で分けてください。`);
  }
  return warnings;
}

interface Issue {
  message: string;
  page: AdminPage;
  /** 概要の行にも同じ事が出るか。出ない問題だけを、行の上に並べる。 */
  shown?: boolean;
}

/** 棚の受け取りの今の様子。 */
export function shipmentLabel(shipment: ShipmentStatus | undefined): string {
  switch (shipment?.state) {
    case "receiving": return "同期しています";
    case "paused": return "同期を再開できます";
    case "assembling": return "組み立てています";
    case "ready": return shipment.restarting ? "切り替えています" : "再起動で切り替わります";
    case "failed": return "同期できませんでした";
    default: return "なし";
  }
}

/** 空きがこれより少なければ知らせる。 */
export const LOW_FREE_BYTES = 10 * 1024 ** 3;

/** 証明書の期限がこれより近ければ知らせる。 */
export const CERTIFICATE_WARNING_MS = 30 * 24 * 60 * 60 * 1000;

/** サーバーが自分で作る証明書の期限は二千年ほど先で、日付を見せても意味が無い。 */
export const endless = (expiresAt: string) => new Date(expiresAt).getFullYear() >= 3000;

/** バックアップの保存先のうち、空きを見るのに要る分。 */
type BackupFolder = Pick<ServerBackupList, "sameDrive" | "unreachable" | "freeBytes">;

/** ライブラリと別のドライブにある保存先の空きが少なければ、その量。同じドライブなら、ライブラリの側で知らせる。 */
export const lowBackupSpace = (folder: BackupFolder | undefined): number | null =>
  folder && !folder.sameDrive && !folder.unreachable && folder.freeBytes !== null && folder.freeBytes < LOW_FREE_BYTES ? folder.freeBytes : null;

/** 今ある問題を、重い順に返す。無ければ空。 */
export function findIssues(status: AdminStatus, storage: Storage | undefined, folder?: BackupFolder, now = Date.now()): Issue[] {
  const issues: Issue[] = [];
  const certificate = status.certificate;
  if (certificate && Date.parse(certificate.expiresAt) - now < CERTIFICATE_WARNING_MS) {
    const when = Date.parse(certificate.expiresAt) <= now ? "証明書の期限が切れています" : "証明書の期限が近づいています";
    const how = certificate.source === "files"
      ? "ファイルを入れ替えてから、サーバーを再起動してください"
      : "サーバーのPCで証明書と秘密鍵のファイルを両方削除し、再起動してから、端末を登録し直してください";
    issues.push({ message: `${when}。${how}`, page: "settings" });
  }
  if (storage?.freeBytes !== null && storage?.freeBytes !== undefined && storage.freeBytes < LOW_FREE_BYTES) {
    issues.push({ message: `ドライブの空きが少なくなっています（${bytes(storage.freeBytes)}）`, page: "library" });
  }
  const backupFree = lowBackupSpace(folder);
  if (folder?.unreachable) {
    issues.push({ message: "バックアップの保存先を開けません。ドライブがつながっているか確かめるか、別の場所に変えてください", page: "library" });
  } else if (backupFree !== null) {
    issues.push({ message: `バックアップの保存先の空きが少なくなっています（${bytes(backupFree)}）`, page: "library" });
  }
  if (status.update?.lastError) {
    issues.push({ message: `サーバーの更新に問題があります（${formatFreshness(status.update.lastCheckedAt)}に確認）`, page: "settings", shown: true });
  }
  if (status.shipment?.state === "failed") {
    issues.push({ message: "ライブラリを同期できませんでした", page: "library", shown: true });
  }
  if (status.backup && backupProblems(status.backup).length > 0) {
    issues.push({ message: "バックアップを作れませんでした", page: "library", shown: true });
  }
  if (status.updates?.enabled) {
    for (const { key, label } of SERVER_UPDATE_SOURCES) {
      if (status.updates.sources.find((source) => source.source === key)?.expired) {
        issues.push({ message: `${label}の接続の期限が切れています`, page: "autosave", shown: true });
      }
    }
  }
  const unreached = (status.notify ?? []).filter((target) => target.failed).map((target) => target.host);
  if (unreached.length > 0) {
    issues.push({ message: `通知を送れませんでした（${unreached.join("、")}）`, page: "settings" });
  }
  return issues;
}

/** 接続の設定の書きかけ。分けない間も管理用のアドレスを覚えておく。 */
export interface ConnectionDraft {
  listen: string;
  split: boolean;
  /** null の間はサーバーが返す現在の既定値を使う。 */
  adminListen: string | null;
  publicUrl: string;
  tls: Connection["tls"];
  /** 空なら今のファイルのまま。 */
  cert: string;
  key: string;
}

export function draftConnection(connection: Connection): ConnectionDraft {
  return {
    listen: connection.listen,
    split: connection.adminListen !== null,
    adminListen: connection.adminListen,
    publicUrl: connection.publicUrl ?? "",
    tls: connection.tls,
    cert: "",
    key: "",
  };
}

export function sameConnection(a: Connection, b: Connection): boolean {
  return a.listen === b.listen && a.adminListen === b.adminListen && a.publicUrl === b.publicUrl && a.tls === b.tls;
}
