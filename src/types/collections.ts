import type { ShelfEntry, SourceKind } from "@/types/library";
import type { CollectionCoverMode } from "@shared/collectionCover";

export type { CollectionCoverMode };

export interface WorkKey {
  source: string;
  sourceId: string;
}

export type CollectionKind = "ordered" | "unordered";

/** コレクションの要約が持つ、測れる値すべて。 */
export type CollectionSortBy =
  | "created_at"
  | "updated_at"
  | "name"
  | "member_count"
  | "available_count"
  | "length"
  | "revision";

/**
 * 候補の見つかり方。読む順のある続き物か、味が同じテーマか。
 *
 * これは**候補を見比べるとき**の手がかりである。どの証拠で見つかったかで、
 * 採るかどうかの判断が変わる。作ったあとの束には出さない — 走査は続き物を
 * 順序付き、テーマを順序なしで作るので、「順序付き」の紋とほぼ必ず一致し、
 * 二つ並べても片方がもう片方の言い換えになるだけだった。
 */
type CollectionTrack = "manual" | "sequence" | "theme";

/** 名前がどこから来たか。`manual` は自動命名で上書きしない。 */
export type CollectionNameSource = "manual" | "title" | "series" | "tags" | "author" | "llm";

/** モザイク表紙の1マス。表紙が無いメンバーも紋を描く材料を持つ。 */
export interface CollectionCoverTile {
  source: SourceKind;
  sourceId: string;
  title: string;
  authorName: string;
  coverPath: string | null;
}

export interface WorkCollectionSummary {
  id: string;
  name: string;
  description: string | null;
  collectionKind: CollectionKind;
  /** 棚の表紙はファイルの識別子。`shelfFileUrl` で URL にする。 */
  coverPath: string | null;
  coverMode: CollectionCoverMode;
  coverImagePath: string | null;
  /** 並び順の先頭から最大4件。表紙が無いメンバーも席を残す。 */
  coverTiles: CollectionCoverTile[];
  nameSource: CollectionNameSource;
  revision: number;
  memberCount: number;
  availableCount: number;
  totalTextLength: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkCollectionMember {
  collectionId: string;
  source: SourceKind;
  sourceId: string;
  title: string;
  authorName: string;
  coverPath: string | null;
  textLength: number;
  position: number;
  memberRole: "main" | "supplement" | "appendix" | string;
  addedBy: "manual" | "suggestion" | "import" | string;
  pinned: boolean;
  note: string | null;
  missing: boolean;
  createdAt: string;
  updatedAt: string;
  /** 保存済みメンバーの作品そのもの。棚と同じ `WorkCard` に渡せる。 */
  work: ShelfEntry | null;
  /** 同じ作品の別版。続きではないので、行の中に畳む。 */
  editions: ShelfEntry[];
}

export interface WorkCollection extends WorkCollectionSummary {
  members: WorkCollectionMember[];
}

export interface WorkCollectionInput {
  id?: string | null;
  name: string;
  description?: string | null;
  collectionKind: CollectionKind;
  coverMode?: CollectionCoverMode | null;
  coverImagePath?: string | null;
  nameSource?: CollectionNameSource | null;
}

export interface CollectionSuggestionEvidence {
  kind: "seed" | "official_series" | "content_link" | "same_author" | "title_similarity" | "semantic_similarity" | string;
  label: string;
  contribution: number;
}

export interface CollectionSuggestionMember extends WorkKey {
  /** 棚の作品（UUID）。 */
  work?: string | null;
  title: string;
  authorName: string;
  coverPath: string | null;
  textLength: number;
  proposedPosition: number;
  score: number;
  selected: boolean;
  evidence: CollectionSuggestionEvidence[];
}

/** 束の名前の案。一つに決めず、どこから来た案かを添えて並べる。 */
export interface CollectionNameCandidate {
  source: CollectionNameSource;
  name: string;
  label: string;
  modelId?: string | null;
  promptVersion?: string | null;
  createdAt?: string | null;
}

/** 候補と作品の重なるコレクション。`shared` は、すでに入っている作品（UUID）。 */
export interface SuggestionOverlap {
  collection: string;
  name: string;
  shared: string[];
}

/** 候補を確かめている途中の、直しかけの内容。 */
export interface SuggestionDraft {
  name: string;
  /** 読む順。 */
  order: WorkKey[];
  /** チェックを外した作品。 */
  excluded: WorkKey[];
}

export interface CollectionSuggestion {
  id: string;
  proposedName: string;
  nameOptions: CollectionNameCandidate[];
  collectionKind: CollectionKind;
  track: CollectionTrack;
  origin: "seed" | "sweep" | string;
  /** 「なぜこれが束なのか」の一行。確度%の代わりに画面へ出す。 */
  evidenceSummary: string;
  score: number;
  ruleVersion: string;
  state: "pending" | "accepted" | "rejected";
  /** あとで決めることにした候補。 */
  held: boolean;
  /** 直しかけの名前・順・選択。まだ直していなければ null。 */
  draft: SuggestionDraft | null;
  /** 候補の作品がすでに入っているコレクション。共通の作品が多い順。 */
  overlaps: SuggestionOverlap[];
  members: CollectionSuggestionMember[];
  createdAt: string;
  updatedAt: string;
}

/**
 * 棚の走査の結果。
 *
 * 束にならなかったものも返る。「催眠」759作はまとまりではなく絞り込みの結果
 * なので束にはしないが、確かに一つの見方ではあるので保存した検索として勧める。
 */
export interface CollectionSweepResult {
  bundles: CollectionSuggestion[];
  savedSearchSuggestions: SavedSearchSuggestion[];
  /** 題材の束まで探せたか。意味索引が読めないと続き物だけになる。 */
  semanticUsed: boolean;
  /** 探せなかったときの理由。探せたなら null。 */
  note: string | null;
}

/**
 * すでにあるコレクションへ、あとから入れるとよさそうな一作。
 *
 * 束は作った時点で閉じない。新作は毎日届くし、旧作をあとから保存することも
 * ある。「作ったときの顔ぶれ」に縛られる理由が無いのは、名前と同じである。
 */
export interface CollectionAdditionCandidate {
  source: string;
  sourceId: string;
  /** 棚の作品（UUID）。 */
  work?: string | null;
  title: string;
  authorName: string;
  coverPath: string | null;
  textLength: number;
  publishedAt: string;
  /** 0.0〜1.0。走査の束と同じ尺度。 */
  confidence: number;
  /** なぜこの一作なのかの一行。 */
  reason: string;
  evidence: CollectionSuggestionEvidence[];
}

/** 追加候補を探した結果。空であることと、探せなかったことを混ぜない。 */
export interface CollectionAdditionResult {
  collectionId: string;
  collectionName: string;
  candidates: CollectionAdditionCandidate[];
  /** 本文ベクトルまで見て測れたか。 */
  semanticUsed: boolean;
  /** 測れなかったときの理由。使えたなら null。 */
  note: string | null;
  /** 下限を越えた候補の総数。出したのはこのうち上位だけ。 */
  eligibleCount: number;
}

/** 束にするには大きすぎるタグ。保存した検索としてなら意味がある。 */
export interface SavedSearchSuggestion {
  tag: string;
  workCount: number;
  /** なぜ束にしなかったのかの一行。 */
  reason: string;
}
