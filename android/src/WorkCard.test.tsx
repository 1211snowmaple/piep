import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NavigationProvider } from "./appHistory";
import type { PcWork } from "./pcApi";
import { WorkCard } from "./WorkCard";

const work: PcWork = {
  id: "0195f1c2-0000-7000-8000-000000000001", snapshotId: "s", source: "pixiv", sourceId: "1", title: "星を編む人 第十二話",
  authorName: "遠野つむぎ", authorId: "8", contentType: "novel", tags: ["連載"], excerpt: "夜空の糸をたどる。<br>二行目", textLength: 32640, assetCount: 2,
  hasCover: false, currentVersion: 1, edited: false, editId: null, favorite: false, favoriteGeneration: "0", watching: false, seriesTitle: "星を編む人", seriesId: "2",
  readingScope: { libraryId: "l1", subjectId: "u1" }, sourceCreatedAt: "2026-12-01T00:00:00Z", savedAt: "2026-12-02T00:00:00Z",
};

function card(props: Partial<React.ComponentProps<typeof WorkCard>> = {}) {
  const onRead = vi.fn();
  const onDetail = vi.fn();
  const navigation = { canBrowseServer: true, canWriteFavorites: false, push: vi.fn(), replace: vi.fn(), back: vi.fn(), depth: 1 } as unknown as React.ComponentProps<typeof NavigationProvider>["value"];
  const view = render(<QueryClientProvider client={new QueryClient()}><NavigationProvider value={navigation}>
    <WorkCard work={work} onRead={onRead} onDetail={onDetail} {...props} />
  </NavigationProvider></QueryClientProvider>);
  const marks = () => [...view.container.querySelectorAll(".work-card__mark")].map((node) => node.textContent);
  return { ...view, onRead, onDetail, marks };
}

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("携帯の作品カード", () => {
  it("シリーズ名は題の上に一度だけ出し、押したときの名前は全部を読む", () => {
    card();
    expect(screen.getAllByRole("button", { name: "星を編む人 第十二話を開く" }).find((node) => node.className === "work-card__title")).toHaveProperty("textContent", "第十二話");
    expect(screen.getByRole("button", { name: "シリーズ 星を編む人 を開く" }).textContent).toBe("星を編む人");
  });

  it("余白と読むボタンは読み、「その他」の作品の詳細は先頭を開く", () => {
    const { container, onRead, onDetail } = card();
    fireEvent.click(container.querySelector(".work-card__facts")!);
    fireEvent.click(container.querySelector(".work-card__read")!);
    // 面は表紙とあらすじから、読むと決めた「読む」は本文から始める。
    expect(onRead.mock.calls).toEqual([[], ["body"]]);
    expect(onDetail).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "星を編む人 第十二話のその他の操作" }));
    fireEvent.click(screen.getByRole("button", { name: "作品の詳細" }));
    expect(onDetail).toHaveBeenCalledTimes(1);
    expect(onRead).toHaveBeenCalledTimes(2);
  });

  it("読書中は割合と「続き」、読み終えた作品は「読了」を出す", () => {
    const midway = card({ reading: 42 });
    expect(midway.marks()).toEqual(["読書中 42%"]);
    expect(screen.getByRole("button", { name: "星を編む人 第十二話の続きを読む" }).textContent).toBe("続き");
    midway.unmount();
    const finished = card({ reading: "finished", work: { ...work, currentVersion: 3 } });
    expect(finished.marks()).toEqual(["読了", "履歴 3版"]);
    expect(finished.container.querySelector(".work-card__read")!.textContent).toBe("読む");
  });

  it("文字数は公開日と並べて必ず出す", () => {
    const { container } = card({ prefix: "12 ページ" });
    expect([...container.querySelectorAll(".work-card__fact")].map((node) => node.textContent)).toEqual(["2026/12/01", "32,640字"]);
  });
});
