import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { serverRemoteStatus } from "./serverApi";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

beforeEach(() => vi.mocked(invoke).mockReset());

it("取得元ごとの様子が無い 0.49 のサーバーの返事を、自動保存の設定として渡さない", async () => {
  // 0.49.0 が実際に返す形。
  const updates = { available: true, enabled: false, time: "03:00", credentials: ["pixiv"], lastRun: null, nextDay: null };
  vi.mocked(invoke).mockResolvedValue({ version: "0.49.0", updates });
  expect(await serverRemoteStatus()).toEqual({ version: "0.49.0", updates: undefined, updatesOutdated: true });
});

it("今のサーバーの返事は、そのまま渡す", async () => {
  const status = { version: "0.50.0", updates: { available: true, enabled: false, time: "03:00", checking: false, sources: [] } };
  vi.mocked(invoke).mockResolvedValue(status);
  expect(await serverRemoteStatus()).toBe(status);
  vi.mocked(invoke).mockResolvedValue({ version: "0.50.0" });
  expect(await serverRemoteStatus()).toEqual({ version: "0.50.0" });
});
