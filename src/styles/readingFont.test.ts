import { parse } from "postcss";
import { describe, expect, it } from "vitest";
import androidCss from "../../android/src/App.css?raw";
import androidDesktopCss from "../../android/src/App.desktop.css?raw";
import androidReaderCss from "../../android/src/App.reader.css?raw";
import tokensCss from "@shared/design/tokens.css?raw";
import { READING_FONT_VARIABLE } from "@/features/reader/readingFont";
import appCss from "./app.css?raw";

function declarations(css: string, selector: string, property: string): string[] {
  const values: string[] = [];
  parse(css).walkRules((rule) => {
    if (rule.selectors.includes(selector)) {
      rule.walkDecls(property, (declaration) => { values.push(declaration.value); });
    }
  });
  return values;
}

describe("本文の書体", () => {
  const readingFont = `var(${READING_FONT_VARIABLE})`;

  it("予備の書体を共通のトークンに置く", () => {
    expect(declarations(tokensCss, ":root", READING_FONT_VARIABLE))
      .toEqual(['"Noto Sans JP", "Yu Gothic UI", sans-serif']);
  });

  it.each([
    ".reader-content",
    ".reader-content figcaption",
    ".version-preview__text",
    ".editor-preview-document",
    ".editor-preview-series",
    ".editor-preview-document figcaption",
    ".editor-preview-page-break",
  ])("%s に本文共通の書体を使う", (selector) => {
    expect(declarations(appCss, selector, "font-family")).toEqual([readingFont]);
  });

  it("携帯の画面全体は共通の書体を使い、本文では選んだ書体が効く", () => {
    expect(declarations(androidCss, ":root", "font-family")).toEqual([]);
    expect(declarations(androidDesktopCss, ":root", "font-family")).toEqual(["var(--piep-font)"]);
    expect(declarations(androidReaderCss, ".reading-paper", "font-family")).toEqual([]);
  });
});
