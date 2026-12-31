import { READER_FONTS, READER_TYPE_DEFAULTS, READER_TYPE_LIMITS, readerTypeFont, readerTypeNumber, type ReaderFont } from "@shared/readerType";

export interface ReaderSettings {
  fontSize: number;
  lineHeight: number;
  maxWidth: number;
  font: ReaderFont;
  theme: "paper" | "white" | "night";
  /**
   * 縦書き。EPUB には最初からある設定なのに、読む画面にだけ無かった。
   * 日本語の小説を読むための道具として、これは欠けたままにできない。
   */
  writing: "horizontal" | "vertical";
}

export const defaults: ReaderSettings = {
  fontSize: READER_TYPE_DEFAULTS.fontSize,
  lineHeight: READER_TYPE_DEFAULTS.lineHeight,
  maxWidth: READER_TYPE_DEFAULTS.width,
  font: READER_TYPE_DEFAULTS.font,
  theme: "white",
  writing: "horizontal",
};

/** 覚えていた設定を、いまの範囲・刻み・選択肢に収める（範囲を変えても古い値で崩れない）。 */
export function readerSettings(stored: Partial<Record<keyof ReaderSettings, unknown>> | null | undefined): ReaderSettings {
  const value = stored ?? {};
  return {
    fontSize: readerTypeNumber(value.fontSize, READER_TYPE_LIMITS.fontSize, defaults.fontSize),
    lineHeight: readerTypeNumber(value.lineHeight, READER_TYPE_LIMITS.lineHeight, defaults.lineHeight),
    maxWidth: readerTypeNumber(value.maxWidth, READER_TYPE_LIMITS.width, defaults.maxWidth),
    font: readerTypeFont(value.font, Object.keys(READER_FONTS) as ReaderFont[], defaults.font),
    theme: value.theme === "paper" || value.theme === "night" ? value.theme : "white",
    writing: value.writing === "vertical" ? "vertical" : "horizontal",
  };
}
