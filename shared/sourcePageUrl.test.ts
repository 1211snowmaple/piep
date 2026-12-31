import { expect, it } from "vitest";
import { sourcePageUrl } from "./sourcePageUrl";

it("points at the page of a work, an author, and a series", () => {
  expect(sourcePageUrl("pixiv", "10")).toBe("https://www.pixiv.net/novel/show.php?id=10");
  expect(sourcePageUrl("pixiv", "10", "person")).toBe("https://www.pixiv.net/users/10");
  expect(sourcePageUrl("pixiv", "10", "series")).toBe("https://www.pixiv.net/novel/series/10");
  expect(sourcePageUrl("fanbox", "minato", "author")).toBe("https://www.fanbox.cc/@minato");
  expect(sourcePageUrl("fanbox", "10", "article", "minato")).toBe("https://www.fanbox.cc/@minato/posts/10");
  expect(sourcePageUrl("elsewhere", "10")).toBeNull();
});
