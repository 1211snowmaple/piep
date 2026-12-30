/** Rust の EPUB の処理と共有する型。項目名は serde の出力に合わせる。 */

export interface InfoField {
  key: string;
  label: string;
  enabled: boolean;
}

export interface TemplateSettings {
  label: string;
  description: string;
  /** 出力で自動選択するとき、このひな形が受け持つと申し出る取得元。 */
  appliesTo: string[];
  language: string;
  pageProgression: "ltr" | "rtl";
  includeCoverPage: boolean;
  includeInfoPage: boolean;
  includeNcx: boolean;
  chapterToc: boolean;
  coverInReadingOrder: boolean;
  infoFields: InfoField[];
  strings: Record<string, string>;
}

/** 保存していない書きかけ。書き換えたファイルの中身と、変えていれば設定。 */
export interface TemplateDraft {
  files: Record<string, string>;
  settings: TemplateSettings | null;
}

export interface TemplateInfo {
  name: string;
  isBuiltin: boolean;
  fileCount: number;
  settings: TemplateSettings;
}

export interface TemplateFile {
  filename: string;
  sizeBytes: number;
  /** ファイルが、アプリに同梱した写しのままかどうか。 */
  customized: boolean;
}

export interface TemplateFileKind {
  filename: string;
  purpose: string;
  language: "css" | "xml";
}

/** ひな形が置ける値の 1 つと、プレビュー中の作品でのその中身。 */
export interface DataField {
  path: string;
  group: string;
  label: string;
  sample: string;
  available: boolean;
}

export interface EpubValidationIssue {
  severity: "error" | "warning";
  code: string;
  location: string;
  message: string;
}

export interface EpubValidationReport {
  path: string;
  valid: boolean;
  fileSizeBytes: number;
  issues: EpubValidationIssue[];
}

export interface TemplatePreview {
  sampleTitle: string;
  sampleSource: string;
  sampleWorkId: number | string | null;
  css: string;
  cover: string | null;
  info: string | null;
  page: string | null;
  nav: string;
  opf: string;
  ncx: string | null;
  issues: EpubValidationIssue[];
  fields: DataField[];
}

/** 書き出しを試した一冊。`published` 以外はファイルを置いていない。 */
export interface ExportedBook {
  /** 棚の作品の ID。 */
  workId: string;
  /** `invalid` は、作れたが検査を通らなかった本。 */
  status: "published" | "invalid" | "failed";
  path: string | null;
  fileSizeBytes: number | null;
  error: string | null;
  issues: EpubValidationIssue[];
}

export interface ExportBatchResult {
  /** 試した本。頼んだ順に並ぶ。 */
  books: ExportedBook[];
  /** 途中で止めた。残りは手つかずなので、キューから外してはいけない。 */
  canceled: boolean;
  /** 止めたために一度も試していない作品。キューに残す。 */
  skippedIds: string[];
}

export interface ExportProgress {
  phase: string;
  /** 一冊ずつの知らせのときの、棚の作品の ID。 */
  workId: string | null;
  currentTitle: string;
  currentIndex: number;
  totalCount: number;
  message: string;
}
