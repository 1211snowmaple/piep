import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Group, SegmentedControl, Stack, Text, Tooltip } from "@mantine/core";
import { useLocalStorage } from "@mantine/hooks";
import { Icons, IconSize, type LucideIcon } from "@/lib/icons";
import { formatNumber } from "@/lib/format";
import { MAX_NUMBERED_OFFSET } from "@shared/mobileApi";

/**
 * 長い一覧の読み進め方。関連度順は点数を境に続きを引くため、ページ番号を
 * 指定できない。ページ送りを選んでいても、自動読み込みを使うと案内する。
 * 自動読み込みでも次を手動で出すボタンは使える。
 */
export type PagingMode = "auto" | "pages";

/**
 * 読み込み方を別々に覚える単位。
 *
 * 画面ではなく**一覧**ごとに分ける。ライブラリは一つの画面だが、作品・作者・
 * コレクションは中身も件数も違うので、同じ好みで縛る理由が無い。
 * 増やしたときは `PAGING_SCOPES` にも足す - 設定画面はそこから作る。
 */
export type PagingScope =
  | "library-works"
  | "library-entities"
  | "library-collections"
  | "entity"
  | "collection-members";

/** 個別の設定。`inherit` は「全体に従う」。 */
export type PagingPreference = PagingMode | "inherit";

/** 設定画面が個別に並べる一覧。名前は画面上の呼び方に合わせる。 */
export const PAGING_SCOPES: { value: PagingScope; label: string }[] = [
  { value: "library-works", label: "ライブラリ・作品" },
  { value: "library-entities", label: "ライブラリ・作者とシリーズ" },
  { value: "library-collections", label: "ライブラリ・コレクション" },
  { value: "entity", label: "作者・シリーズのページ" },
  { value: "collection-members", label: "コレクションの中身" },
];

const STORAGE_KEY = "piep.paging-mode";
const PAGE_SIZE_KEY = "piep.page-size";

/** 設定画面に並べる件数。許せる範囲は別に定める。 */
export const PAGE_SIZE_OPTIONS = [20, 40, 60, 100] as const;
export const DEFAULT_PAGE_SIZE = 20;

/**
 * 設定は最初の描画で読む。後から読むと一度だけ自動読み込みとして描画され、
 * `?page=2` が消えて作品から戻っても一ページ目に戻ってしまう。
 * 開いたばかりの作者画面も、ページをめくったかのように動いていた。
 */
const READ_ON_FIRST_RENDER = { getInitialValueInEffect: false } as const;

/** 保存された設定を棚の一覧処理へ渡せる範囲。 */
const MIN_PAGE_SIZE = 5;
const MAX_PAGE_SIZE = 200;

/** SQLite の OFFSET で読み飛ばす件数を抑える。先の結果は自動読み込みでたどれる。 */
export function maxDirectNumberedPage(pageSize: number): number {
  const size = Number.isSafeInteger(pageSize)
    ? Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, pageSize))
    : DEFAULT_PAGE_SIZE;
  return Math.floor(MAX_NUMBERED_OFFSET / size) + 1;
}

interface NormalizedNumberedPage {
  page: number;
  maxPage: number;
  /** URL のページ番号が、直接移動できる上限を超えた。 */
  exceededLimit: boolean;
  /** URL に入れる値。一ページ目は項目を省く。 */
  urlValue: string | null;
}

/** URL のページ番号を検査し、棚へ渡す OFFSET が上限を超えないようにする。 */
export function normalizeNumberedPage(raw: string | null, pageSize: number): NormalizedNumberedPage {
  const maxPage = maxDirectNumberedPage(pageSize);
  const digitsOnly = raw !== null && /^\d+$/.test(raw);
  const numeric = digitsOnly ? Number(raw) : 1;
  const exceededLimit = digitsOnly && numeric > 0 && (!Number.isSafeInteger(numeric) || numeric > maxPage);
  const page = exceededLimit
    ? maxPage
    : Number.isSafeInteger(numeric) && numeric > 0
      ? numeric
      : 1;
  return { page, maxPage, exceededLimit, urlValue: page > 1 ? String(page) : null };
}

/**
 * `?page=` を整え、リンクの番号を上限に丸めたことを覚えておく。
 * URL を置き換えても案内を残す。一瞬で消えると、別のページが開いた理由が伝わらない。
 */
export function useBoundedNumberedPage(
  enabled: boolean,
  params: URLSearchParams,
  setParams: (params: URLSearchParams, options?: { replace?: boolean }) => void,
  pageSize: number,
  beforePageChange?: (params: URLSearchParams) => void,
) {
  const raw = params.get("page");
  const normalized = normalizeNumberedPage(raw, pageSize);
  const desired = enabled ? normalized.urlValue : null;
  const [limitNotice, setLimitNotice] = useState(false);
  const normalizationTarget = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    // 直前にここで直した URL なら案内を残す。別の有効な URL に来たら下で消す。
    if (normalizationTarget.current !== undefined && raw === normalizationTarget.current) {
      normalizationTarget.current = undefined;
      return;
    }

    setLimitNotice(enabled && normalized.exceededLimit);
    if (raw === desired) return;

    normalizationTarget.current = desired;
    const next = new URLSearchParams(params);
    if (desired === null) next.delete("page"); else next.set("page", desired);
    setParams(next, { replace: true });
  }, [desired, enabled, normalized.exceededLimit, params, raw, setParams]);

  const setPage = useCallback((page: number) => {
    const boundedPage = Number.isFinite(page)
      ? Math.min(normalized.maxPage, Math.max(1, Math.trunc(page)))
      : 1;
    const next = new URLSearchParams(params);
    if (boundedPage > 1) next.set("page", String(boundedPage)); else next.delete("page");
    if (next.toString() === params.toString()) return;
    // ボタンを押したときだけ、次の行が表示されたあとに使うスクロール位置を予約する。
    beforePageChange?.(next);
    setParams(next, { replace: false });
    setLimitNotice(false);
  }, [beforePageChange, normalized.maxPage, params, setParams]);
  const clearLimitNotice = useCallback(() => setLimitNotice(false), []);
  return { ...normalized, limitNotice, setPage, clearLimitNotice };
}

export function usePageSize(): [number, (size: number) => void] {
  const [stored, setStored] = useLocalStorage<unknown>({ key: PAGE_SIZE_KEY, defaultValue: DEFAULT_PAGE_SIZE, ...READ_ON_FIRST_RENDER });
  // 設定画面に並ぶ件数は選びやすい候補。許せる範囲の数を受け付け、
  // 画面にない値を手で指定しても黙って二十件に戻さない。
  const size = typeof stored === "number" && Number.isSafeInteger(stored) && stored >= MIN_PAGE_SIZE && stored <= MAX_PAGE_SIZE
    ? stored
    : DEFAULT_PAGE_SIZE;
  return [size, (next) => setStored(next)];
}

function readMode(stored: unknown): PagingMode {
  // 旧設定の `manual` は自動読み込みに戻す。次を出すボタンは引き続き使える。
  return stored === "pages" ? "pages" : "auto";
}

/**
 * 全体の既定。個別に決めていない一覧は、これに従う。
 *
 * 設定画面の「まとめて変える」がここを書く。個別の上書きも同時に消すので、
 * 押した結果がどの画面でも同じになる。
 */
export function useDefaultPagingMode(): [PagingMode, (mode: PagingMode) => void] {
  const [stored, setStored] = useLocalStorage<unknown>({ key: STORAGE_KEY, defaultValue: "auto", ...READ_ON_FIRST_RENDER });
  return [readMode(stored), (next) => setStored(next)];
}

/**
 * 一覧ひとつぶんの上書き。`inherit` は「全体に従う」。
 *
 * 設定画面が個別に選ばせる単位でもある。一覧の読み込み方は画面ごとに向き不向き
 * があり（束の中身は番号で飛びたいが、棚は流し読みしたい、など）、全部を一つの
 * 好みに縛ると、どちらかが必ず不便になる。
 */
export function useScopedPagingPreference(
  scope: PagingScope,
): [PagingPreference, (preference: PagingPreference) => void] {
  const [stored, setStored] = useLocalStorage<unknown>({
    key: `${STORAGE_KEY}.${scope}`,
    defaultValue: "inherit",
    ...READ_ON_FIRST_RENDER,
  });
  const preference: PagingPreference = stored === "pages" || stored === "auto" ? stored : "inherit";
  return [preference, (next) => setStored(next)];
}

/**
 * その一覧で実際に使う読み込み方。
 *
 * **ボタンで変えると、その一覧の上書きとして残る。** localStorage なので、
 * アプリを閉じても次に開いたときの状態は同じである。上書きを持たない一覧は
 * 全体の既定に従うので、設定でまとめて変えるとそれらは追いついてくる。
 */
export function usePagingMode(scope: PagingScope): [PagingMode, (mode: PagingMode) => void] {
  const [fallback] = useDefaultPagingMode();
  const [preference, setPreference] = useScopedPagingPreference(scope);
  return [preference === "inherit" ? fallback : preference, (next) => setPreference(next)];
}

/**
 * 件数の横に切り替えを置き、二つの読み込み方のどちらかを開かずに見分けられるようにする。
 * 一覧の下に置くと、行が次々に増えて切り替えまでたどり着けない。
 */
export function PagingModeToggle({ scope, size = "xs", page }: {
  scope: PagingScope;
  size?: "xs" | "sm";
  /** 開いているページ。二ページ目以降にいる間は、設定によらず番号で出ている。 */
  page?: { current: number; onGoTo: (page: number) => void };
}) {
  const numbered = (page?.current ?? 1) > 1;
  const [mode, setMode] = usePagingMode(scope);
  const options: { value: PagingMode; label: string; icon: LucideIcon; hint: string }[] = [
    { value: "auto", label: "続けて", icon: Icons.pagingContinuous, hint: "スクロールすると続きを自動で読み込みます" },
    { value: "pages", label: "ページ番号", icon: Icons.pagingNumbered, hint: "ページ番号で移動します（並び順を選んでいるときのみ）" },
  ];
  return (
    <SegmentedControl
      size={size}
      value={numbered ? "pages" : mode}
      onChange={(value) => {
        setMode(value as PagingMode);
        if (value === "auto" && numbered) page?.onGoTo(1);
      }}
      aria-label="一覧の読み込み方"
      data={options.map((option) => ({
        value: option.value,
        label: (
          <Tooltip label={option.hint} multiline w={240}>
            <Group gap={5} wrap="nowrap" component="span">
              <option.icon size={IconSize.inline} aria-hidden />
              <span className="paging-mode__label">{option.label}</span>
            </Group>
          </Tooltip>
        ),
      }))}
    />
  );
}

interface ListPagerProps {
  /** どの一覧か。読み込み方をこの単位で覚える。 */
  scope: PagingScope;
  hasNext: boolean;
  loading: boolean;
  /** 読み込み済みの件数。 */
  loaded: number;
  /** 確認できている総件数。 */
  total: number | null;
  onLoad: () => void;
  /** 続きはあるが、一度に並べる上限で止めた。 */
  stopped?: boolean;
  unit?: string;
  /** ページ番号で移動できる一覧だけに渡す。 */
  pages?: {
    /** 一ページ目を 1 とする。 */
    current: number;
    size: number;
    onGoTo: (page: number) => void;
    /** OFFSET を使って直接移動できる最後のページ。 */
    maxDirectPage?: number;
    /** リンクのページ番号を直接移動の上限に丸めた。 */
    limitNotice?: boolean;
    /** ページ番号を使えない場合に知らせる理由。 */
    unavailableReason?: string | null;
  };
}

/**
 * 現在のページ前後の番号と、省いた範囲の印を並べる。
 * `slots` は枠の幅に入る数。窓が広ければ行き先を多く見せる。
 */
export function pageWindow(current: number, last: number, slots: number): (number | "gap")[] {
  const budget = Math.max(5, Math.min(slots, last));
  if (last <= budget) return Array.from({ length: last }, (_, index) => index + 1);

  // 最初と最後は必ず開けるようにし、省略の印を置いた残りに現在の前後を並べる。
  const inner = Math.max(1, budget - 2 - (current > 3 ? 1 : 0) - (current < last - 2 ? 1 : 0));
  let start = Math.max(2, current - Math.floor((inner - 1) / 2));
  let end = start + inner - 1;
  if (end > last - 1) {
    end = last - 1;
    start = Math.max(2, end - inner + 1);
  }

  const out: (number | "gap")[] = [1];
  if (start > 2) out.push("gap");
  for (let page = start; page <= end; page += 1) out.push(page);
  if (end < last - 1) out.push("gap");
  out.push(last);
  return out;
}

/** ページ番号のボタン一つと、次のボタンまでの間隔の目安。 */
const PAGE_BUTTON_WIDTH = 50;
/** 両端に置く「前へ」「次へ」のために取っておく幅。 */
const PAGE_EDGE_WIDTH = 196;
/**
 * 番号が増えると行き先を探しにくくなるため、広い窓にも上限を設ける。
 * よく使う現在の前後と、両端のページを残す。
 */
const MAX_PAGE_SLOTS = 9;

/** 使える幅に入るページ番号の数。 */
function usePageSlots(ref: React.RefObject<HTMLDivElement | null>): number {
  const [slots, setSlots] = useState(7);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      const usable = element.clientWidth - PAGE_EDGE_WIDTH;
      setSlots(Math.max(5, Math.min(MAX_PAGE_SLOTS, Math.floor(usable / PAGE_BUTTON_WIDTH))));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return slots;
}

/**
 * ライブラリと作者などの一覧で、読み進め方と残りの表示を揃える。
 * 自動読み込みは長い一覧を追いやすい。末尾の操作に移りたい場合は、
 * 行が増えて末尾が逃げないページ番号を選べる。
 */
export function ListPager({ scope, hasNext, loading, loaded, total, onLoad, stopped = false, unit = "件", pages }: ListPagerProps) {
  const [stored] = usePagingMode(scope);
  // 番号を指定できない一覧では自動読み込みを使う。
  // 続けて読む設定でも、ページ番号の付いた住所を開いている間は番号で出す。設定は変えない。
  const numbersUnavailable = stored === "pages" && (!pages || Boolean(pages.unavailableReason));
  const mode: PagingMode = numbersUnavailable ? "auto" : pages && pages.current > 1 && !pages.unavailableReason ? "pages" : stored;
  const sentinelRef = useRef<HTMLDivElement>(null);
  const pagerRef = useRef<HTMLDivElement>(null);
  const slots = usePageSlots(pagerRef);
  const loadRef = useRef(onLoad);
  const canLoadRef = useRef(false);
  loadRef.current = onLoad;
  canLoadRef.current = hasNext && !loading && mode === "auto";

  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || !hasNext || mode !== "auto" || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (canLoadRef.current && entries.some((entry) => entry.isIntersecting)) {
        // 一度の長いスクロールで同じページを重ねて要求しないよう、すぐ監視を外す。
        canLoadRef.current = false;
        loadRef.current();
      }
    }, { rootMargin: "480px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasNext, mode]);

  const remaining = total === null ? null : Math.max(0, total - loaded);
  const reason = (numbersUnavailable || (stopped && !hasNext)) && pages?.unavailableReason
    ? <Text size="xs" c="dimmed" ta="center" maw={420}>{pages.unavailableReason}</Text>
    : null;

  // 読み込み方を変えても同じ要素で幅を測る。番号表示のときだけ測ると、
  // 切り替えで計測されず、広い窓にも最初の目安の数しか出ない。
  return (
    <Stack className="list-pager" align="center" gap={10} mt="xl" w="100%" ref={pagerRef}>
      {mode === "pages" && pages ? (
        <PageNumbers
          current={pages.current}
          // 全件を数え直さないと最後の番号が分からない一覧もある。その場合も次の
          // ページがあると分かれば「次へ」を出し、最初のページで行き止まりにしない。
          actualLast={total === null
            ? pages.current + (hasNext ? 1 : 0)
            : Math.max(1, Math.ceil(total / pages.size))}
          maxDirectPage={pages.maxDirectPage}
          limitNotice={pages.limitNotice}
          openEnded={total === null && hasNext}
          slots={slots}
          loading={loading}
          onGoTo={pages.onGoTo}
          total={total}
          unit={unit}
        />
      ) : !hasNext ? (
        <>
          {loaded > 0 && <Text size="xs" c="dimmed">{stopped ? `続けて表示できるのは${formatNumber(loaded)}${unit}までです` : `すべて表示しました（${formatNumber(loaded)}${unit}）`}</Text>}
          {stopped && pages && !pages.unavailableReason && (
            <Button variant="default" onClick={() => pages.onGoTo(Math.floor(loaded / pages.size) + 1)}>続きをページ番号で開く</Button>
          )}
          {reason}
        </>
      ) : (
        <>
          {/* わざと大きさを持たせる。面積 0 の要素は交差していると確実には通知されず、
              次の分を読むかはこの要素で決まる。 */}
          <div ref={sentinelRef} aria-hidden style={{ width: "100%", height: 1 }} />
          <Button
            variant="default"
            loading={loading}
            onClick={onLoad}
            leftSection={<Icons.down size={IconSize.menu} />}
          >
            {remaining === null ? "さらに読み込む" : `さらに読み込む（残り${formatNumber(remaining)}${unit}）`}
          </Button>
          {total !== null && (
            <Text size="xs" c="dimmed">{formatNumber(loaded)} / {formatNumber(total)}{unit}を表示中</Text>
          )}
          {reason}
        </>
      )}
    </Stack>
  );
}

/**
 * 長い一覧で何度も押すため、番号は押しやすい大きさにし、幅に応じて
 * 表示する数を変える。読み込み方の切り替えは一覧の先頭の件数の横に置く。
 */
function PageNumbers({ current, actualLast, maxDirectPage, limitNotice = false, openEnded = false, slots, loading, onGoTo, total, unit }: {
  current: number;
  actualLast: number;
  maxDirectPage?: number;
  limitNotice?: boolean;
  /** 最後のページが分からないので、表示の末尾に最後の番号を置かない。 */
  openEnded?: boolean;
  slots: number;
  loading: boolean;
  onGoTo: (page: number) => void;
  total: number | null;
  unit: string;
}) {
  const last = Math.max(1, Math.min(actualLast, maxDirectPage ?? actualLast));
  const directLimitReached = actualLast > last;
  return (
    <>
      <Group gap={6} justify="center" wrap="nowrap" w="100%" className="list-pager__pages">
        <Button className="list-pager__edge" size="sm" variant="default" disabled={current <= 1 || loading} onClick={() => onGoTo(current - 1)} leftSection={<Icons.previous size={IconSize.inline} />}>前へ</Button>
        {pageWindow(current, last, slots).map((page, index) => page === "gap"
          ? <Text key={`gap-${index}`} size="sm" c="dimmed" px={2}>…</Text>
          : (
            <Button
              key={page}
              className="list-pager__page"
              size="sm"
              variant={page === current ? "filled" : "default"}
              disabled={loading}
              onClick={() => onGoTo(page)}
              aria-current={page === current ? "page" : undefined}
              aria-label={`${page}ページ目`}
            >
              {page}
            </Button>
          ))}
        {openEnded && <Text size="sm" c="dimmed" px={2}>…</Text>}
        <Button className="list-pager__edge" size="sm" variant="default" disabled={current >= last || loading} onClick={() => onGoTo(current + 1)} rightSection={<Icons.next size={IconSize.inline} />}>次へ</Button>
      </Group>
      {total !== null
        ? directLimitReached
          ? <Text size="xs" c="dimmed">{formatNumber(total)}{unit}中 {current}ページ目・ページ番号は{last}ページ目まで</Text>
          : <Text size="xs" c="dimmed">{formatNumber(total)}{unit}中 {current} / {last}ページ</Text>
        : <Text size="xs" c="dimmed">{current}ページ目{openEnded ? "" : "（最後）"}</Text>}
      {(directLimitReached || limitNotice) && (
        <Text size="xs" c="dimmed" ta="center" maw={520}>
          ページ番号で開けるのは{maxDirectPage ?? last}ページ目までです。それより先の{unit === "件" ? "もの" : unit}は、並び順を逆にするか、絞り込んでください。
        </Text>
      )}
    </>
  );
}
