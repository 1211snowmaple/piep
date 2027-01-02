import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PcWork } from "./pcApi";
import { ReaderNextSheet } from "./ReaderNextSheet";

vi.mock("./appHistory", () => ({ homePage: {}, useAppNavigation: () => ({ canBrowseServer: false }) }));
vi.mock("./pcApi", async (original) => ({ ...await original<object>(), listOfflineWorks: async () => [] }));
afterEach(cleanup);

const work = { id: "work", source: "pixiv", sourceId: "1", title: "作品", authorName: "作者", authorId: "7", currentVersion: 2 } as PcWork;
const versions = [1, 2].map((version) => ({ snapshotId: `s${version}`, version, textLength: 5, savedAt: "" }));
const onVersion = vi.fn();
const show = (props: Partial<Parameters<typeof ReaderNextSheet>[0]> = {}) => render(<QueryClientProvider client={new QueryClient()}>
  <ReaderNextSheet work={work} versions={versions} selectedVersion={null} latestEdited={false} offline={false} onVersion={onVersion} onClose={() => {}} {...props} />
</QueryClientProvider>);

it("候補が無いと分かったら、そう伝える", async () => {
  show();
  expect(screen.queryByText("次に読む候補はありません")).toBeNull();
  expect(await screen.findByText("次に読む候補はありません")).toBeTruthy();
});

it("読む版を選べ、版が一つなら出さない", () => {
  show();
  fireEvent.change(screen.getByLabelText("読む版"), { target: { value: "1" } });
  expect(onVersion).toHaveBeenCalledWith(1);
  cleanup();
  show({ versions: versions.slice(1) });
  expect(screen.queryByLabelText("読む版")).toBeNull();
});

it("端末内の作品では、保存した版を伝える", () => {
  show({ offline: true });
  expect(screen.getByText(/端末に保存した第2版/)).toBeTruthy();
  expect(screen.queryByLabelText("読む版")).toBeNull();
});
