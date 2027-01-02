import { describe, expect, it } from "vitest";
import type { AdminStatus, Connection } from "./api";
import { addressProblem, adminPlace, bytes, connectionWarnings, draftConnection, findIssues, isNewer, pageFromName, sameConnection, stamp, windowLabel } from "./format";

const status = (overrides: Partial<AdminStatus> = {}): AdminStatus => ({
  version: "0.36.0",
  apiVersion: 2,
  shelf: { libraryId: "0190", syncEpoch: "0191", works: "10" },
  devices: [],
  publicUrl: null,
  certificate: null,
  update: null,
  serverName: "Maple",
  startedAt: "2026-11-05T00:00:00Z",
  adminWeb: "available",
  ...overrides,
});

describe("format", () => {
  it("compares versions by number", () => {
    expect(isNewer("0.36.0", "0.35.9")).toBe(true);
    expect(isNewer("0.100.0", "0.99.0")).toBe(true);
    expect(isNewer("0.36.0", "0.36.0")).toBe(false);
    expect(isNewer("0.35.0", "0.36.0")).toBe(false);
    expect(isNewer(null, "0.36.0")).toBe(false);
  });

  it("writes sizes and windows for people", () => {
    expect(bytes(512)).toBe("512 B");
    expect(bytes(1536)).toBe("1.5 KB");
    expect(bytes(null)).toBe("不明");
    expect(windowLabel("03:00-06:00")).toBe("3:00〜6:00");
    expect(windowLabel("22:30-05:00")).toBe("22:30〜5:00");
  });

  it("lists problems with the heaviest first", () => {
    expect(findIssues(status(), undefined)).toEqual([]);
    const issues = findIssues(
      status({
        shipment: { state: "failed", shipmentId: null, generation: null, works: null, restarting: null, error: "x" },
        update: { auto: true, window: "03:00-06:00", phase: { state: "idle" }, latest: null, lastCheckedAt: null, lastError: "失敗", lastAppliedAt: null, skipped: ["0.36.1"], previous: null },
      }),
      { contentBytes: 0, databaseBytes: 0, indexBytes: 0, freeBytes: 1024 },
    );
    expect(issues.map((issue) => issue.page)).toEqual(["library", "settings", "library"]);
    // 飛ばす版は問題ではない。起動できなかったことは lastError に残り、自分で戻した版も飛ばすため。
    expect(issues.some((issue) => issue.message.includes("0.36.1"))).toBe(false);
  });

  it("別のドライブにある保存先の空きと、開けない保存先も知らせる", () => {
    const messages = (folder: Parameters<typeof findIssues>[2]) => findIssues(status(), undefined, folder).map((issue) => issue.message);
    expect(messages({ sameDrive: false, unreachable: false, freeBytes: 1024 ** 3 })[0]).toContain("バックアップの保存先の空きが少なくなっています");
    expect(messages({ sameDrive: false, unreachable: true, freeBytes: null })[0]).toContain("保存先を開けません");
    // 同じドライブなら、ライブラリの空きと二重に知らせない。
    expect(messages({ sameDrive: true, unreachable: false, freeBytes: 1024 ** 3 })).toEqual([]);
    expect(messages({ sameDrive: false, unreachable: false, freeBytes: 50 * 1024 ** 3 })).toEqual([]);
  });

  it("現行のページ名だけを受け付ける", () => {
    expect(pageFromName("settings")).toBe("settings");
    expect(pageFromName("security")).toBeNull();
    expect(pageFromName("account")).toBe("account");
    expect(pageFromName("nothing")).toBeNull();
  });

  it("lines up record times to the second", () => {
    expect(stamp(new Date(2026, 10, 7, 9, 5, 3), false)).toBe("11/07 09:05:03");
    expect(stamp(new Date(2025, 0, 2, 23, 59, 59), true)).toBe("2025/01/02 23:59:59");
  });
});

const connection = (overrides: Partial<Connection> = {}): Connection => ({
  listen: "127.0.0.1:38777",
  adminListen: null,
  publicUrl: null,
  localAdmin: null,
  tls: "none",
  ...overrides,
});

describe("connection", () => {
  it("says where the admin page is", () => {
    expect(adminPlace(connection())).toEqual({ url: "http://127.0.0.1:38777/admin/", thisMachineOnly: true });
    expect(adminPlace(connection({ adminListen: "0.0.0.0:38778", tls: "self-signed" }))).toEqual({ url: "https://サーバーのPCのアドレス:38778/admin/", thisMachineOnly: false, placeholder: true });
    expect(adminPlace(connection({ publicUrl: "https://example.com/", localAdmin: "127.0.0.1:38778" }))).toEqual({ url: "http://127.0.0.1:38778/admin/", thisMachineOnly: true });
    expect(adminPlace(connection({ publicUrl: "https://example.com/" }))).toBeNull();
  });

  it("warns only when the login page is reachable from outside", () => {
    expect(connectionWarnings(connection())).toEqual([]);
    expect(connectionWarnings(connection({ listen: "0.0.0.0:38777", tls: "self-signed" }))).toHaveLength(1);
    // 公開の URL があれば、管理画面はこの機械の中にしか出ない。
    expect(connectionWarnings(connection({ listen: "0.0.0.0:38777", tls: "self-signed", publicUrl: "https://example.com/", localAdmin: "127.0.0.1:38778" }))).toEqual([]);
    expect(connectionWarnings(connection({ adminListen: "192.168.1.2:38778", tls: "self-signed" }))[0]).toContain("192.168.1.2:38778");
  });

  it("drafts from the saved settings and compares them", () => {
    const saved = connection({ adminListen: "127.0.0.1:40000", publicUrl: "https://example.com/" });
    expect(draftConnection(saved)).toMatchObject({ split: true, adminListen: "127.0.0.1:40000", publicUrl: "https://example.com/", cert: "", key: "" });
    expect(draftConnection(connection())).toMatchObject({ split: false, adminListen: null, publicUrl: "" });
    expect(sameConnection(saved, { ...saved, localAdmin: "127.0.0.1:38778" })).toBe(true);
    expect(sameConnection(saved, { ...saved, tls: "self-signed" })).toBe(false);
  });
});

it("形の違うアドレスは、保存する前に知らせる", () => {
  const connection = { listen: "127.0.0.1:38777", adminListen: null, publicUrl: null, localAdmin: null, tls: "self-signed" as const };
  for (const listen of ["127.0.0.1:38777", "0.0.0.0:1", "[::]:38777", "[::1]:65535"]) expect(addressProblem({ ...connection, listen })).toBeNull();
  for (const listen of ["abc", "127.0.0.1", "127.0.0.1:0", "127.0.0.1:70000", "localhost:38777", "999.1.1.1:80", ""]) expect(addressProblem({ ...connection, listen })).toContain("携帯用のアドレス");
  // 証明書なしで外へ開けると、サーバーは断る。確認の窓を出す前に同じ理由を伝える。
  expect(addressProblem({ ...connection, tls: "none", listen: "0.0.0.0:38777" })).toContain("HTTPS");
  expect(addressProblem({ ...connection, tls: "none", listen: "127.0.0.1:38777" })).toBeNull();
  expect(addressProblem({ ...connection, adminListen: "abc" })).toContain("管理画面用のアドレス");
  expect(addressProblem({ ...connection, publicUrl: "http://example.com/" })).toContain("公開URL");
  expect(addressProblem({ ...connection, publicUrl: "https://example.com/piep/" })).toBeNull();
});
