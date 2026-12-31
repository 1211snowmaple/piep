import { MantineProvider } from "@mantine/core";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AddWatchTargetModal, watchTargetFromUrl } from "./AddWatchTargetModal";

describe("監視対象の追加", () => {
  it("URL から種類・取得元・IDを読み、作品やほかのサイトの URL は断る", () => {
    expect(watchTargetFromUrl("https://www.pixiv.net/users/789/novels")).toEqual({ targetType: "author", source: "pixiv", sourceKey: "789" });
    expect(watchTargetFromUrl("https://www.pixiv.net/novel/series/456")).toEqual({ targetType: "series", source: "pixiv", sourceKey: "456" });
    expect(watchTargetFromUrl("https://sample.fanbox.cc/")).toEqual({ targetType: "author", source: "fanbox", sourceKey: "sample" });
    expect(watchTargetFromUrl("https://www.pixiv.net/novel/show.php?id=1")).toBe("unsupported");
    expect(watchTargetFromUrl("https://example.com/users/1")).toBe("unsupported");
    expect(watchTargetFromUrl("789")).toBeNull();
  });

  it("表示名が空ならIDを名前にし、追加できないときは入れた内容と理由を残す", async () => {
    const onAdd = vi.fn().mockRejectedValueOnce(new Error("ライブラリに書き込めません")).mockResolvedValueOnce(undefined);
    const onClose = vi.fn();
    render(<MantineProvider><AddWatchTargetModal opened group={null} onClose={onClose} onAdd={onAdd} /></MantineProvider>);
    const key = await screen.findByLabelText("URLかID");
    fireEvent.change(key, { target: { value: "https://www.pixiv.net/novel/series/456" } });
    expect(key).toHaveValue("456");
    expect(screen.getByRole("radio", { name: "シリーズ" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "追加" }));
    expect(await screen.findByText("ライブラリに書き込めません")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(key).toHaveValue("456");
    fireEvent.click(screen.getByRole("button", { name: "追加" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onAdd).toHaveBeenLastCalledWith({ targetType: "series", source: "pixiv", sourceKey: "456", displayName: "456" });
  });
});
