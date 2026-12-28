import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import {
  acceptCollectionSuggestion,
  generateCollectionSuggestion,
  rejectCollectionSuggestion,
  restoreCollectionSuggestion,
  suggestionNameOverride,
} from "@/services/collectionApi";
import { exportCollectionEpub } from "@/services/epubApi";

describe("collectionApi", () => {
  beforeEach(() => invoke.mockReset());


  it("sends suggestion seeds and the user's final member selection separately", async () => {
    invoke.mockResolvedValue({ id: "suggestion-1", members: [] });
    const seeds = ["01a1db13-0000-7000-8000-000000000004", "01a1db13-0000-7000-8000-000000000008"];
    await generateCollectionSuggestion(seeds, 40);
    expect(invoke).toHaveBeenLastCalledWith("generate_collection_suggestion", {
      request: { seedWorks: seeds, limit: 40 },
    });

    const memberKeys = [{ source: "pixiv", sourceId: "4" }];
    await acceptCollectionSuggestion({ suggestionId: "suggestion-1", memberKeys });
    expect(invoke).toHaveBeenLastCalledWith("accept_collection_suggestion", {
      input: { suggestionId: "suggestion-1", memberKeys },
    });
  });

  it("does not turn an untouched automatic suggestion name into a manual name", () => {
    expect(suggestionNameOverride("題名からの案", "題名からの案")).toBeUndefined();
    expect(suggestionNameOverride("題名からの案", "利用者が直した名前")).toBe("利用者が直した名前");
  });

  /** 却下は「提案まるごと」ではなく、利用者が残した作品だけを対象にする。
   *  チェックを外した作品まで恒久ブロックしないための境界である。 */
  it("scopes a rejection to the works the reader left selected", async () => {
    invoke.mockResolvedValue(true);
    const memberKeys = [{ source: "pixiv", sourceId: "7" }];
    await rejectCollectionSuggestion("suggestion-1", memberKeys);
    expect(invoke).toHaveBeenLastCalledWith("reject_collection_suggestion", {
      suggestionId: "suggestion-1",
      memberKeys,
    });

    await rejectCollectionSuggestion("suggestion-2");
    expect(invoke).toHaveBeenLastCalledWith("reject_collection_suggestion", {
      suggestionId: "suggestion-2",
      memberKeys: null,
    });

    await restoreCollectionSuggestion("suggestion-2");
    expect(invoke).toHaveBeenLastCalledWith("restore_collection_suggestion", { suggestionId: "suggestion-2" });
  });


  /** シリーズにも同じ入口がある。作者にしか無いと、同じ画面で作りが割れる。 */

  /** 欠落作品があっても、利用者が承知すれば書き出せる。既定は中止のまま。 */
  it("carries the skip-missing decision into the collection EPUB export", async () => {
    invoke.mockResolvedValue("C:/out/collection.epub");
    await exportCollectionEpub("collection-1", "__auto__", "C:/out");
    expect(invoke).toHaveBeenLastCalledWith("export_collection_epub", {
      collectionId: "collection-1", templateName: "__auto__", outputDir: "C:/out", compressOptions: null, skipMissing: false, writingMode: null, shelf: false,
    });

    await exportCollectionEpub("collection-1", "__auto__", "C:/out", true);
    expect(invoke).toHaveBeenLastCalledWith("export_collection_epub", {
      collectionId: "collection-1", templateName: "__auto__", outputDir: "C:/out", compressOptions: null, skipMissing: true, writingMode: null, shelf: false,
    });
  });

  /** 画像最適化と組み方を渡す口が塞がっていたころは、シリーズを束ねた
   *  いちばん大きい本だけが無圧縮・横書きで出ていた。 */
  it("carries the image and writing-mode choices into the collection EPUB export", async () => {
    invoke.mockResolvedValue("C:/out/collection.epub");
    await exportCollectionEpub("collection-1", "__auto__", "C:/out", true, { enabled: true, webpQuality: 78 }, "vertical");
    expect(invoke).toHaveBeenLastCalledWith("export_collection_epub", {
      collectionId: "collection-1",
      templateName: "__auto__",
      outputDir: "C:/out",
      compressOptions: { enabled: true, webpQuality: 78 },
      skipMissing: true,
      writingMode: "vertical",
      shelf: false,
    });
  });

  it("asks for the collection of the new shelf when the page shows the new shelf", async () => {
    invoke.mockResolvedValue("C:/out/collection.epub");
    await exportCollectionEpub("c-new", "__auto__", "C:/out", false, null, null, true);
    expect(invoke).toHaveBeenLastCalledWith("export_collection_epub", expect.objectContaining({ collectionId: "c-new", shelf: true }));
  });
});
