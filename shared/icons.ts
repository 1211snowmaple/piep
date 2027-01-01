import {
  ALargeSmall,
  SlidersHorizontal,
  ChevronsDown,
  ChevronsLeft,
  ChevronsRight,
  LoaderCircle,
  Activity,
  Send,
  LogOut,
  Smartphone,
  AlertTriangle,
  AppWindow,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowDownUp,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Ban,
  EyeOff,
  Bookmark,
  BookMarked,
  Braces,
  BookmarkPlus,
  BookCheck,
  BookCopy,
  BookOpen,
  BookPlus,
  BookText,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  ClipboardPaste,
  Clock3,
  Copy as CopyIcon,
  Database,
  Download,
  Edit3,
  Ellipsis,
  Expand,
  Eye,
  ExternalLink,
  File,
  FileCode2,
  FileDiff,
  FileImage,
  FileText,
  Files,
  Filter,
  FolderOpen,
  FolderSync,
  Gauge,
  GalleryHorizontalEnd,
  Globe2,
  Grid2X2,
  GripVertical,
  HardDrive,
  Heading2,
  Heart,
  History,
  Home,
  ImageDown,
  ImagePlus,
  Images,
  Inbox,
  Info,
  KeyRound,
  LayoutTemplate,
  Library,
  LibraryBig,
  Link2,
  List,
  ListChecks,
  ListRestart,
  LockKeyhole,
  Maximize2,
  Menu,
  Minimize2,
  Minus,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Palette,
  Pause,
  Pilcrow,
  Play,
  Plus,
  Quote,
  CloudDownload,
  Server,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Save,
  ScanLine,
  Search,
  SearchCheck,
  Share2,
  Settings,
  Settings2,
  ShieldCheck,
  Shrink,
  Sparkles,
  Sun,
  TableOfContents,
  Tag,
  TextSelect,
  Trash2,
  TriangleAlert,
  Type,
  Upload,
  UserRound,
  Users,
  X,
  XCircle,
  type LucideIcon,
} from "lucide-react";

/**
 * 同じ操作の絵が画面によって変わらないよう、役割から絵を選ぶ。
 * 新しい役割はここに足し、画面からは `lucide-react` の絵を直接選ばない。
 * デスクトップと携帯で同じ表を使う。携帯だけにある役割もここへ足す。
 */
export const Icons = {
  // 作品
  read: BookOpen,
  favorite: Heart,
  watch: RefreshCw,
  workDetail: Info,
  edit: Edit3,
  textLength: FileText,
  assets: Images,
  /** 取得元での公開日。 */
  publishedDate: CalendarDays,
  searchMatch: SearchCheck,
  /**
   * 作品情報を開く（携帯）。一覧のカード、読書画面のどちらからでも同じ絵にする。
   * 「この作品について」と読める本と行の絵（2026-11-07 に利用者が選んだ）。
   * デスクトップでは同じ絵が EPUB の行き先なので、デスクトップに作品情報の入口を作るときは絵を決め直す。
   */
  workInfo: BookText,

  // EPUB
  /** 書き出し待ちのキューへの入口。 */
  epub: BookText,
  epubAdd: BookPlus,
  epubQueued: BookCheck,
  epubTemplate: FileCode2,
  /** 書き出す EPUB での画像の扱い。 */
  epubImages: ImageDown,
  epubPreview: Eye,
  epubDuplicate: CopyIcon,
  /** ひな形のページに配置できる作品の項目。 */
  epubDataField: Braces,
  /** 本に入れるページとその順番。 */
  epubStructure: LayoutTemplate,

  // 作者・シリーズ・タグ
  person: UserRound,
  people: Users,
  /** 個別のシリーズとシリーズ一覧で同じ絵を使う。 */
  series: Library,
  nextReads: BookCopy,
  library: LibraryBig,
  /** 取得元や公式シリーズをまたいで利用者がまとめた作品。 */
  collection: GalleryHorizontalEnd,
  collectionSuggest: Sparkles,
  tag: Tag,
  savedSearchItem: BookMarked,

  // 画面の移動
  home: Home,
  send: Send,
  copy: CopyIcon,
  phone: Smartphone,
  logout: LogOut,
  search: Search,
  savedSearch: Bookmark,
  saveSearch: BookmarkPlus,
  /** 取得元から作品を棚に保存する入口。 */
  collect: Download,
  /** 取得元で作品の新着と改稿を確かめる。 */
  updates: RefreshCw,
  checkNow: SearchCheck,
  /** 取得元で直された作品。 */
  revised: FileDiff,
  /** piep 本体の更新。 */
  appUpdate: CloudDownload,
  server: Server,
  /** デスクトップ版とサーバーのライブラリをそろえる。回る矢印だけの絵は、取得元の確認に使う。 */
  sync: FolderSync,
  /** 進行中の処理とその結果を知らせる。 */
  activity: Activity,
  history: ListRestart,
  settings: Settings,
  /** 棚の検査と手入れ。 */
  diagnostics: Gauge,
  /** 通信の間隔・再試行や、履歴の保存期間を設定する。 */
  advancedSettings: SlidersHorizontal,
  help: CircleHelp,
  appMenu: Menu,

  // 移動・開閉
  back: ArrowLeft,
  forward: ArrowRight,
  up: ArrowUp,
  down: ArrowDown,
  previous: ChevronLeft,
  next: ChevronRight,
  expand: ChevronDown,
  sidebarClose: PanelLeftClose,
  sidebarOpen: PanelLeftOpen,
  panelClose: PanelRightClose,
  panelOpen: PanelRightOpen,
  /** パネルを窓全体に広げる。 */
  maximize: Maximize2,
  /** 広げたパネルを元の場所に戻す。 */
  minimize: Minimize2,
  fullscreenEnter: Expand,
  fullscreenExit: Shrink,
  drag: GripVertical,

  // 操作
  add: Plus,
  remove: Minus,
  confirm: Check,
  cancel: X,
  delete: Trash2,
  save: Save,
  retry: RotateCw,
  undo: RotateCcw,
  redo: RotateCw,
  pause: Pause,
  resume: Play,
  stop: Ban,
  /** 「今後この候補を出さない」。削除ではなく、見えなくする操作。 */
  hide: EyeOff,
  more: Ellipsis,
  sort: ArrowDownUp,
  filter: Filter,
  viewGrid: Grid2X2,
  viewList: List,
  /** スクロールに合わせて続きを読み込む。 */
  pagingContinuous: ChevronsDown,
  /** 番号の付いたページを一つずつ送る。 */
  pagingNumbered: Files,
  select: ListChecks,
  paste: ClipboardPaste,
  externalLink: ExternalLink,
  link: Link2,
  openFolder: FolderOpen,
  /** ほかのアプリへ渡す。 */
  share: Share2,

  // 状態
  success: CheckCircle2,
  failure: XCircle,
  warning: TriangleAlert,
  /** 画面を表示できないときに使う。 */
  error: AlertTriangle,
  /** 表示できた画面の中に添える注意。 */
  notice: CircleAlert,
  info: Info,
  pending: Clock3,
  empty: Inbox,

  // 保管とデータ
  database: Database,
  storage: HardDrive,
  archive: Archive,
  restore: ArchiveRestore,
  import: Upload,
  export: Download,
  file: File,
  imageFile: FileImage,
  versionHistory: History,
  optimize: Sparkles,

  // 表示と設定
  themeLight: Sun,
  themeDark: Moon,
  appearance: Palette,
  credentials: KeyRound,
  secure: ShieldCheck,
  desktopApp: AppWindow,
  /** 内蔵ブラウザで開く。保存（下向き矢印）とは別の意味なので絵も分ける。 */
  inAppBrowser: AppWindow,
  browser: Globe2,
  secureConnection: LockKeyhole,
  readerSettings: Settings2,
  typography: Type,

  // ---- 携帯だけの役割 -------------------------------------------------------
  /** 上部のバーで前の画面へ戻る。携帯では矢印でなく山形にする。 */
  navigateUp: ChevronLeft,
  /** 端末に保存した作品の棚。 */
  offlineShelf: Smartphone,
  /** 作品を端末に保存する。 */
  saveOffline: Download,
  /** 処理の途中。回して見せる。 */
  busy: LoaderCircle,
  /** 読書画面の目次。 */
  tableOfContents: TableOfContents,
  /** 読書画面の文字設定。 */
  textSettings: ALargeSmall,
  /** 本文の文字を選ぶ。 */
  selectText: TextSelect,
  /** 読書画面で、まとめて前へ・先へ送る。 */
  skipBack: ChevronsLeft,
  skipForward: ChevronsRight,

  // 編集のブロック
  paragraph: Pilcrow,
  heading: Heading2,
  quote: Quote,
  separator: ScanLine,
  insertImage: ImagePlus,
} as const satisfies Record<string, LucideIcon>;


/** 同じ役割の絵が隣り合う項目で違う大きさにならないよう、用途ごとにそろえる。 */
export const IconSize = {
  /** メタデータや札の小さな文字の横。 */
  inline: 13,
  /** メニュー項目と小さなボタン。 */
  menu: 15,
  /** 単独の操作ボタンとカード上の操作。 */
  action: 17,
  /** サイドバーと上部の操作。 */
  nav: 18,
  /** 節の見出しや、内容が空のときの案内。 */
  feature: 22,
  /** 大きな代替画像の中央に置く印。 */
  hero: 30,
  /** プロフィール画像が無いときの印。 */
  avatar: 42,
} as const;

export type { LucideIcon };

/** サイドバーに並ぶ棚の印。デスクトップと携帯で同じ絵にする。 */
export const SHELF_ICON = {
  all: Icons.library,
  favorite: Icons.favorite,
  reading: Icons.read,
  finished: Icons.success,
  // 回る矢印はカードの更新監視・新作の確認と同じ絵で、並ぶと見分けられない。中身が変わった紙にする。
  revised: Icons.revised,
  // 時計は「処理を待っている」の絵。ここは利用者が見るべき作品なので、注意の絵にする。
  attention: Icons.notice,
} as const;
