import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";

/** 組んだ管理画面。サーバーが実行ファイルに埋め込む物と同じ。 */
const DIST = path.resolve(import.meta.dirname, "../src-tauri/admin-dist");
const ORIGIN = "http://admin.test";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };

const NOW = new Date(2026, 11, 31, 14, 0).getTime();
const HOUR = 3_600_000;
const iso = (at: number) => new Date(at).toISOString();

/** 揃っている・問題が重なっている・入れた直後。 */
export type AdminState = "fine" | "trouble" | "first";

function answers(state: AdminState): Record<string, unknown> {
  const bad = state === "trouble";
  const first = state === "first";
  const check = (source: string, index: number, overrides: object = {}) => ({ id: `check-${index}`, source, newWorksOnly: true, startedAt: NOW - index * 6 * HOUR, status: "completed", processed: 337, totals: 337, saved: 4, errors: 0, held: 0, ...overrides });
  const source = (name: string, overrides: object = {}) => ({ source: name, connected: !first, expired: false, newWorksHours: name === "pixiv" ? 6 : 24, revisionDays: 7, dailySaves: 300, savedToday: 6, nextNewWorks: first ? null : NOW + 4 * HOUR, nextRevisions: first ? null : NOW + 15 * HOUR, lastNewWorks: first ? null : check(name, 1), lastRevisions: null, ...overrides });
  const connection = { listen: "0.0.0.0:38777", adminListen: null, publicUrl: bad ? null : "https://server.example.net", localAdmin: bad ? null : "127.0.0.1:38778", tls: "self-signed" };
  const works = first ? [] : Array.from({ length: 12 }, (_, index) => ({ id: `work-${index}`, source: index % 3 === 2 ? "fanbox" : "pixiv", sourceId: String(100 + index), title: ["放課後の温室と十一の鍵　第十三話　返された鍵", "冬の標本 二", "五月病の竜を外に連れ出す方法を真剣に考えた結果、竜のほうが先に外へ出ていった話", "9月のまとめ"][index % 4], author: ["みなと", "sui"][index % 2], hasCover: false, savedAt: NOW - index * 3 * HOUR }));
  const records = [["library", "ライブラリを公開", "サーバー"], ["login", "ログイン", "ログイン画面", "192.0.2.14"], ["login", "ログイン", "ログイン画面", "2001:db8:85a3::8a2e:370:7334", "パスワードが違います"], ["updates", "自動保存の設定の変更", "ログイン中のブラウザ", "192.0.2.14"], ["device", "端末の登録", "寝室に置いてある少し長い名前のタブレット", "192.0.2.31"], ["update", "更新した", "サーバー"], ["system", "接続の設定の変更", "ログイン中のブラウザ", "192.0.2.14"]]
    .map(([kind, action, actor, ip = null, detail = null], index) => ({ id: 100 - index, at: NOW - index * 5 * HOUR, kind, action, actor, ip, ok: detail === null, detail }));
  return {
    "web/state": { account: true, authenticated: true, serverName: "書斎のサーバー", username: "admin", sessionId: "here" },
    status: {
      version: "0.49.0", apiVersion: 2, serverName: "書斎のサーバー", startedAt: iso(NOW - 50 * HOUR), adminWeb: "available", publicUrl: "https://server.example.net",
      shelf: first ? null : { libraryId: "4f1c2a90-77de-4b0e-9d35-0c51ab7e6f12", syncEpoch: "b2e40d17-16c8-4f3a-8a21-5d9e30c4f7aa", works: "28386" },
      syncedAt: first ? null : NOW - HOUR,
      devices: [{ id: "pc", name: "書斎のPC", role: "admin", createdAt: iso(NOW - 900 * HOUR), lastSeenAt: iso(NOW - HOUR) }, ...(first ? [] : [{ id: "phone", name: "通勤用の携帯", role: "reader", createdAt: iso(NOW - 400 * HOUR), lastSeenAt: iso(NOW - HOUR), readsShelf: true, requestsSaves: true }, { id: "tablet", name: "寝室に置いてある少し長い名前のタブレット", role: "reader", createdAt: iso(NOW - 40 * HOUR), lastSeenAt: null, readsShelf: false }])],
      certificate: { expiresAt: iso(NOW + (bad ? 9 : 90) * 24 * HOUR), source: "self-signed" },
      update: { auto: true, window: "03:00-06:00", phase: { state: "idle" }, latest: bad ? "0.50.0" : "0.49.0", lastCheckedAt: iso(NOW - HOUR), lastError: bad ? "新しいバージョンを取得できませんでした" : null, lastAppliedAt: null, skipped: bad ? ["0.49.1"] : [], previous: "0.48.0" },
      updates: { available: !first, enabled: !first, time: "00:00", checking: false, sources: [source("pixiv"), source("fanbox", bad ? { expired: true, lastNewWorks: check("fanbox", 1, { status: "auth_required", saved: 0 }) } : {})] },
      backup: first ? null : { enabled: true, time: "06:15", keep: 7, weekly: 4, running: false, lastAt: iso(NOW - 5 * HOUR), copies: 11, failed: bad, after: null },
    },
    storage: { contentBytes: 1.44e11, databaseBytes: 9.6e8, indexBytes: 1.8e9, freeBytes: bad ? 3.2e8 : 4.1e11 },
    audit: first ? records.slice(1, 2) : records,
    "works/recent": works,
    "updates/checks": first ? [] : [check("pixiv", 1), check("pixiv", 2, { newWorksOnly: false, processed: 4010, totals: 4010, saved: 0 }), check("pixiv", 4, { status: "paused", saved: 1, processed: 202, held: 2 }), check("fanbox", 5, { status: "auth_required", saved: 0 }), ...Array.from({ length: 12 }, (_, index) => check("pixiv", 6 + index))],
    "updates/checks/check-1/works": works,
    notify: first ? [] : [{ id: "n1", kind: "ntfy", host: "notify.example.net", events: null, heartbeatMinutes: null, failed: bad }, { id: "n2", kind: "uptime-kuma", host: "status-of-the-old-observatory.example.net", events: null, heartbeatMinutes: 5, failed: false }, { id: "n3", kind: "json", host: "192.0.2.40", events: ["works_saved", "backup_finished"], heartbeatMinutes: null, failed: false }],
    saves: first ? [] : ([["saving", null], ["accepted", null], ["attention", "source_busy"], ["attention", "missing"], ["saved", "incomplete"], ...Array.from({ length: 6 }, () => ["saved", null])] as const).map(([status, reason], index) => ({ requestId: `save-${index}`, device: "phone", deviceName: index % 2 ? "寝室に置いてある少し長い名前のタブレット" : "通勤用の携帯", source: index % 3 === 2 ? "fanbox" : "pixiv", sourceId: String(100 + index), status, reason, title: index === 1 ? null : works[index].title, createdAt: NOW - index * HOUR, updatedAt: NOW - index * HOUR })),
    watches: first ? [] : Array.from({ length: 130 }, (_, index) => ({ kind: index < 110 ? "author" : "series", source: index % 7 === 3 ? "fanbox" : "pixiv", sourceKey: String(index), name: ["みなと", "sui", "温室と十一の鍵を巡る、とても長い名前のついた連作の記録", "north_of_the_old_observatory_archive"][index % 4], watching: index % 9 !== 4, checkedAt: index === 6 ? null : NOW - (index % 5) * HOUR, foundAt: index % 5 === 1 ? null : NOW - index * 30 * HOUR, errors: bad && index % 6 === 2 ? 4 : 0 })),
    backups: { folder: "D:\\piep-server\\shelf-backups\\2026年の分をまとめて置いておく場所", defaultFolder: true, sameDrive: true, unreachable: false, freeBytes: bad ? 3.2e8 : 4.1e11, copies: Array.from({ length: 11 }, (_, index) => ({ name: `2026-12-${31 - index}-061500`, at: iso(NOW - index * 24 * HOUR), works: 28380 - index * 9, addedBytes: index === 10 ? null : 9.4e8 })) },
    connection: { running: connection, saved: bad ? { ...connection, tls: "none" } : connection, problem: null, restartable: true, localAdminAddress: "127.0.0.1:38778" },
    sessions: { currentId: "here", sessions: [["here", "Windows Chrome/1", "192.0.2.14"], ["other", "iPhone Safari/1", "2001:db8:85a3::8a2e:370:7334"]].map(([id, label, ip]) => ({ id, label, ip, createdAt: NOW - 90 * HOUR, lastSeenAt: NOW - HOUR, expiresAt: NOW, recentAuthAt: null })) },
    "update/history": first ? [] : [{ at: iso(NOW - 50 * HOUR), from: "0.48.0", to: "0.49.0", result: "applied", downtimeSeconds: 14, reason: null }, { at: iso(NOW - 250 * HOUR), from: "0.47.0", to: "0.47.1", result: "failed", downtimeSeconds: 48, reason: "起動の確認に答えませんでした" }],
    pairings: { payload: "piep-pair:試験用", expiresInSeconds: 600 },
  };
}

/** 組んだ管理画面を、偽の応答で開けるようにする。動いているサーバーは要らない。 */
export async function serveAdmin(page: Page, state: AdminState): Promise<(name: string) => Promise<void>> {
  if (!existsSync(path.join(DIST, "index.html"))) throw new Error("管理画面が組まれていません。npm run build:admin を先に実行してください");
  const api = answers(state);
  await page.clock.setFixedTime(NOW);
  await page.route(`${ORIGIN}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith("/api/admin/")) {
      const answer = api[pathname.slice("/api/admin/".length)];
      await route.fulfill(answer === undefined ? { status: 404, json: { code: "not_found", message: "ありません" } } : { json: answer });
      return;
    }
    const file = path.join(DIST, pathname === "/admin/" ? "index.html" : pathname.slice("/admin/".length));
    await route.fulfill(existsSync(file) ? { body: readFileSync(file), contentType: TYPES[path.extname(file)] ?? "application/octet-stream" } : { status: 404 });
  });
  return async (name) => {
    await page.goto(`${ORIGIN}/admin/#${name}`);
    await page.reload();
  };
}
