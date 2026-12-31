import { useEffect, useMemo, useRef, useState } from "react";
import { useLocalStorage } from "@mantine/hooks";
import { transitionContent } from "@/lib/contentTransition";
import { ActionIcon, Alert, Badge, Button, Checkbox, Collapse, Group, Loader, SegmentedControl, Select, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAppNavigate } from "@/app/router";
import { NamedWorkList } from "@/components/NamedWorkList";
import { WorkCover } from "@/components/WorkCover";
import { AssistLauncher } from "@/features/assist/AssistLauncher";
import { useAssist } from "@/features/assist/useAssist";
import { errorMessage, formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { getProvider } from "@/lib/providers";
import { nameCollectionSuggestion } from "@/services/assistApi";
import { acceptCollectionSuggestion, listCollectionSuggestions, rejectCollectionSuggestion, restoreCollectionSuggestion, suggestionNameOverride } from "@/services/collectionApi";
import { isTauriRuntime } from "@/services/dbApi";
import { shelfContent, shelfFileUrl } from "@/services/shelfApi";
import { invalidateShelf } from "@/features/library/shelf";
import type { CollectionSuggestion, CollectionSuggestionMember, SavedSearchSuggestion, SuggestionDraft, SuggestionOverlap, WorkKey } from "@/types/collections";
import { saveReview, settleReviews } from "./suggestionReviews";
import "./discovery.css";
import { DANGER_CONFIRM } from "@/components/DangerButton";

const EMPTY: CollectionSuggestion[] = [];

/** 本文の HTML を、段落の区切りを残した平文にする（候補の確認の窓は平文で見せる）。 */
function htmlText(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
  doc.querySelectorAll("p, div, h1, h2, h3, h4, h5, h6, li, blockquote").forEach((node) => node.append("\n"));
  return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}
type Track = "sequence" | "theme";

/** 一度に見せる候補の数。
 *
 * 走査は系統ごとに最大 200 件返す。**確度はほぼ横並びで**（実測: 続き物は
 * 200 件すべて 0.90〜0.94、テーマは 0.57〜0.67）、上から順に出しても
 * 「良い順」にはならない。200 件の壁を出されると選ぶ気が失せるので、
 * 確度の高い帯から少数を引いて見せ、引き直せるようにする。
 *
 * 好みの分かれるところなので選べるようにした。覚える場所は端末ごとで、
 * 棚そのものには何も残らない。 */
const SHOWN_CHOICES = [6, 12, 24, 48] as const;
const DEFAULT_SHOWN = 12;
/** 足す先として並べるコレクションの数。共通の作品が多いものから出す。 */
const SHOWN_OVERLAPS = 3;

/** 順番を混ぜる。同じ種を渡すかぎり同じ並びになる。
 *
 * 引き直すまで並びが動かないので、採用や保留のたびに顔ぶれが入れ替わらない。 */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed || 1;
  for (let index = out.length - 1; index > 0; index -= 1) {
    state = (state * 1664525 + 1013904223) % 4294967296;
    const pick = state % (index + 1);
    [out[index], out[pick]] = [out[pick], out[index]];
  }
  return out;
}

/** 題名が、共通タグを並べただけのものか。
 *
 * 名前が取れなかった候補は共通タグを ` / ` で繋いだものになる。**続き物にも
 * これが付く**（実測で 200 件中 87 件）ので、テーマの候補と見分けが付かず、
 * 二つの系統が混ざって見えていた。タグらしさは「短い断片が3つ以上」で見る。 */
function looksLikeTagList(name: string): boolean {
  const parts = name.split(" / ");
  return parts.length >= 3 && parts.every((part) => part.length > 0 && part.length <= 24);
}
interface ReviewDraft { name: string; order: string[]; excluded: string[] }

function memberKey(member: WorkKey): string {
  return `${member.source}\u001f${member.sourceId}`;
}

function initialDraft(suggestion: CollectionSuggestion): ReviewDraft {
  return { name: suggestion.proposedName, order: suggestion.members.map(memberKey), excluded: suggestion.members.filter((member) => member.selected === false).map(memberKey) };
}

/** 棚に残した直しかけの内容を、画面で使う形にする。 */
function savedDraft(suggestion: CollectionSuggestion): ReviewDraft | null {
  const { draft } = suggestion;
  return draft && { name: draft.name, order: draft.order.map(memberKey), excluded: draft.excluded.map(memberKey) };
}

/** 棚に残す形。もとの案のままなら null。 */
function draftToSave(suggestion: CollectionSuggestion, draft: ReviewDraft): SuggestionDraft | null {
  const initial = initialDraft(suggestion);
  const same = draft.name === initial.name && draft.order.join() === initial.order.join()
    && [...draft.excluded].sort().join() === [...initial.excluded].sort().join();
  if (same) return null;
  const keys = new Map(suggestion.members.map(({ source, sourceId }) => [memberKey({ source, sourceId }), { source, sourceId }]));
  const toKeys = (values: string[]) => values.flatMap((value) => keys.get(value) ?? []);
  return { name: draft.name, order: toKeys(draft.order), excluded: toKeys(draft.excluded) };
}

/** 再解析で作品が増えても、確認中の選択と手で直した順序を壊さない。 */
function orderedMembers(suggestion: CollectionSuggestion, draft: ReviewDraft): CollectionSuggestionMember[] {
  const byKey = new Map(suggestion.members.map((member) => [memberKey(member), member]));
  const ordered = draft.order.flatMap((key) => byKey.has(key) ? [byKey.get(key)!] : []);
  const seen = new Set(draft.order);
  return [...ordered, ...suggestion.members.filter((member) => !seen.has(memberKey(member)))];
}

function selectedMembers(suggestion: CollectionSuggestion, draft: ReviewDraft): CollectionSuggestionMember[] {
  return orderedMembers(suggestion, draft).filter((member) => !draft.excluded.includes(memberKey(member)));
}

/** 選んだ作品のうち、そのコレクションにまだ入っていないもの。 */
function newTo(overlap: SuggestionOverlap, chosen: CollectionSuggestionMember[]): CollectionSuggestionMember[] {
  return chosen.filter((member) => !member.work || !overlap.shared.includes(member.work));
}

/** 一覧に出す見出し。
 *
 * 名前が共通タグの羅列なら、**先頭の作品の題を主にする。** タグの羅列は
 * テーマの候補と同じ顔なので、続き物の一覧がテーマ混じりに見えていた。
 * 羅列のほうは添えるだけにして、何のまとまりかは題で分かるようにする。 */
function candidateLabel(suggestion: CollectionSuggestion, draftName?: string): { title: string; note?: string } {
  const name = draftName || suggestion.proposedName;
  if (draftName || !looksLikeTagList(name)) return { title: name };
  const lead = suggestion.members[0]?.title;
  return lead ? { title: lead, note: name } : { title: name };
}

/** 直しかけの内容と保留は棚に残り、閉じても消えない。保留は確認の順番を変えるだけで、否定を保存しない。 */
export function SuggestionInbox({ sweeping, savedSearchIdeas, note, onBusyChange }: {
  sweeping: boolean;
  savedSearchIdeas: SavedSearchSuggestion[];
  note?: string | null;
  onBusyChange?: (busy: boolean) => void;
}) {
  const runtime = isTauriRuntime();
  const navigate = useAppNavigate();
  const queryClient = useQueryClient();
  const { engine } = useAssist("collection_naming");
  const [track, setTrack] = useState<Track>("sequence");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ReviewDraft>>({});
  /** この画面で保留にした・戻した候補。まだ触っていない候補は、棚に残した状態を使う。 */
  const [holds, setHolds] = useState<Record<string, boolean>>({});
  /** 決めた候補と、決めたときの更新日時。元に戻すと日時が変わり、また出てくる。 */
  const [resolved, setResolved] = useState<ReadonlyMap<string, string>>(new Map());
  const [showDeferred, setShowDeferred] = useState(false);
  const [savedSearchOpen, setSavedSearchOpen] = useState(false);
  const [created, setCreated] = useState<{ id: string; name: string; added?: number } | null>(null);
  const [rejected, setRejected] = useState<{ id: string; name: string } | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  /** 引き直しの種。押すたびに別の顔ぶれを見せる。 */
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 4294967296));
  const [shownPerTrack, setShownPerTrack] = useLocalStorage<number>({ key: "piep.discovery.shown", defaultValue: DEFAULT_SHOWN, getInitialValueInEffect: false });
  const candidateButtons = useRef(new Map<string, HTMLButtonElement>());

  const suggestionsQuery = useQuery({
    queryKey: ["collection-suggestions", "pending"],
    queryFn: () => listCollectionSuggestions("pending"),
  });
  const suggestions = (suggestionsQuery.data ?? EMPTY).filter((suggestion) => resolved.get(suggestion.id) !== suggestion.updatedAt).sort((a, b) =>
    Number(b.members.some((m) => m.evidence.some((e) => e.kind === "unregistered"))) - Number(a.members.some((m) => m.evidence.some((e) => e.kind === "unregistered"))));
  const counts = { sequence: suggestions.filter((suggestion) => suggestion.track !== "theme").length, theme: suggestions.filter((suggestion) => suggestion.track === "theme").length };
  const inTrack = suggestions.filter((suggestion) => (suggestion.track === "theme" ? "theme" : "sequence") === track);
  const isHeld = (suggestion: CollectionSuggestion) => holds[suggestion.id] ?? suggestion.held;
  const draftOf = (suggestion: CollectionSuggestion) => drafts[suggestion.id] ?? savedDraft(suggestion);
  const isEdited = (suggestion: CollectionSuggestion) => { const current = draftOf(suggestion); return Boolean(current && draftToSave(suggestion, current)); };
  const deferredCount = inTrack.filter(isHeld).length;
  const term = search.trim().toLocaleLowerCase();
  // 確度の高いほうから帯を取り、その中から引く。確度が横並びなので、
  // 上から 12 件を切ると毎回同じ顔ぶれになる。
  const sample = useMemo(() => {
    const ranked = [...inTrack].sort((a, b) => b.score - a.score);
    const band = ranked.slice(0, Math.max(shownPerTrack * 4, Math.ceil(ranked.length / 2)));
    return new Set(shuffled(band, seed + (track === "theme" ? 7919 : 0)).slice(0, shownPerTrack).map((item) => item.id));
  }, [inTrack, seed, track, shownPerTrack]);
  const filtered = inTrack.filter((suggestion) => isHeld(suggestion) === showDeferred
    // 絞り込みは棚ぜんぶを見る。引いた 12 件の中だけを探しても、探した気にならない。
    && (term ? true : sample.has(suggestion.id) || isHeld(suggestion) || isEdited(suggestion))
    && (!term ||
    [suggestion.proposedName, ...suggestion.members.flatMap((member) => [member.title, member.authorName, getProvider(member.source).label])].some((value) => value.toLocaleLowerCase().includes(term))));
  const selected = filtered.find((suggestion) => suggestion.id === selectedId) ?? filtered[0];
  const selectedIndex = selected ? filtered.findIndex((suggestion) => suggestion.id === selected.id) : -1;
  const draft = selected ? draftOf(selected) ?? initialDraft(selected) : null;

  const keep = (suggestion: CollectionSuggestion, held: boolean, review: ReviewDraft | null) => {
    if (!runtime) return;
    saveReview(suggestion.id, { held, draft: review && draftToSave(suggestion, review) }, (error) =>
      notifications.show({ id: "suggestion-review", color: "red", title: "確認の途中の状態を残せません", message: errorMessage(error) }));
  };
  const updateDraft = (suggestion: CollectionSuggestion, change: (current: ReviewDraft) => ReviewDraft) => {
    const next = change(draftOf(suggestion) ?? initialDraft(suggestion));
    setDrafts((current) => ({ ...current, [suggestion.id]: next }));
    keep(suggestion, isHeld(suggestion), next);
  };
  const invalidate = () => {
    void invalidateShelf(queryClient);
  };
  const finish = ({ id, updatedAt }: CollectionSuggestion) => {
    setResolved((current) => new Map(current).set(id, updatedAt));
    invalidate();
  };
  const accept = useMutation({
    mutationFn: ({ suggestion, draft: review, target }: { suggestion: CollectionSuggestion; draft: ReviewDraft; target?: SuggestionOverlap }) => settleReviews().then(() => acceptCollectionSuggestion({
      suggestionId: suggestion.id,
      memberKeys: selectedMembers(suggestion, review).map(({ source, sourceId }) => ({ source, sourceId })),
      ...(target ? { collection: target.collection } : { name: suggestionNameOverride(suggestion.proposedName, review.name.trim()) }),
    })),
    onSuccess: (collection, { suggestion, draft: review, target }) => {
      finish(suggestion);
      setRejected(null);
      setCreated(target ? { id: target.collection, name: target.name, added: newTo(target, selectedMembers(suggestion, review)).length } : { id: collection.id, name: review.name.trim() });
    },
    onError: (error) => notifications.show({ color: "red", title: "採用できません", message: errorMessage(error) }),
  });
  const reject = useMutation({
    mutationFn: ({ suggestion, members }: { suggestion: CollectionSuggestion; members: CollectionSuggestionMember[] }) => settleReviews().then(() => rejectCollectionSuggestion(suggestion.id, members.map(({ source, sourceId }) => ({ source, sourceId })))),
    onSuccess: (_, { suggestion }) => { finish(suggestion); setCreated(null); setRejected({ id: suggestion.id, name: candidateLabel(suggestion, draftOf(suggestion)?.name).title }); },
    onError: (error) => notifications.show({ color: "red", title: "候補から外せません", message: errorMessage(error) }),
  });
  const restore = useMutation({
    mutationFn: (id: string) => restoreCollectionSuggestion(id),
    onSuccess: (_, id) => {
      setResolved((current) => new Map([...current].filter(([value]) => value !== id)));
      setSelectedId(id);
      setRejected(null);
      invalidate();
    },
    onError: (error) => notifications.show({ color: "red", title: "元に戻せません", message: errorMessage(error) }),
  });
  const askModel = useMutation({
    mutationFn: (suggestion: CollectionSuggestion) => {
      if (!engine) return Promise.reject(new Error("AI機能の接続先が設定されていません"));
      return nameCollectionSuggestion(suggestion.id, engine);
    },
    onSuccess: (updated) => {
      queryClient.setQueryData<CollectionSuggestion[]>(["collection-suggestions", "pending"], (current) => current?.map((item) => item.id === updated.id ? updated : item));
      const proposed = updated.nameOptions.find((option) => option.source === "llm");
      if (proposed) updateDraft(updated, (current) => ({ ...current, name: proposed.name }));
    },
    onError: (error) => notifications.show({ color: "red", title: "名前案を作れません", message: errorMessage(error) }),
  });
  const deciding = accept.isPending || reject.isPending || restore.isPending || askModel.isPending;
  const busy = sweeping || deciding;
  useEffect(() => { onBusyChange?.(deciding); }, [deciding, onBusyChange]);

  const confirmReject = (suggestion: CollectionSuggestion, review: ReviewDraft) => {
    const members = selectedMembers(suggestion, review);
    modals.openConfirmModal({
      title: "この組合せを候補から外す",
      children: <Stack gap="sm"><Text size="sm">選んだ{formatNumber(members.length)}作品の組合せを、同じ規則では再提案しません。チェックを外した作品は対象になりません。</Text><NamedWorkList works={members} /></Stack>,
      labels: { confirm: "候補から外す", cancel: "キャンセル" },
      confirmProps: DANGER_CONFIRM,
      onConfirm: () => reject.mutate({ suggestion, members }),
    });
  };
  const defer = (suggestion: CollectionSuggestion) => {
    setHolds((current) => ({ ...current, [suggestion.id]: !showDeferred }));
    keep(suggestion, !showDeferred, draftOf(suggestion));
  };
  const choose = (id: string) => { setSelectedId(id); setMobileDetail(true); };

  return (
    <div className="discovery-inbox" aria-busy={sweeping || undefined}>
      <div className="discovery-filters">
        <SegmentedControl aria-label="まとまりの種類" value={track} disabled={busy} onChange={(value) => transitionContent(() => { setTrack(value as Track); setShowDeferred(false); setMobileDetail(false); }, { content: () => document.querySelector<HTMLElement>(".discovery-workspace, .discovery-empty") })} data={[{ value: "sequence", label: `続き物 ${formatNumber(counts.sequence)}` }, { value: "theme", label: `テーマ ${formatNumber(counts.theme)}` }]} size="sm" />
        <Text size="xs" c="dimmed">{track === "sequence" ? "シリーズの内側や、保存元をまたぐ続き物も確認できます。" : "読む順を持たない、題材の近い作品のまとまりです。"}</Text>
        <Select aria-label="一度に見せる候補の数" value={String(shownPerTrack)} onChange={(value) => setShownPerTrack(Number(value) || DEFAULT_SHOWN)} data={SHOWN_CHOICES.map((count) => ({ value: String(count), label: `${count}件ずつ` }))} size="xs" w={110} disabled={busy} comboboxProps={{ withinPortal: true }} />
      </div>
      {sweeping && <div className="discovery-notice" role="status"><Loader size="xs" /><Text size="sm">ライブラリを調べています。確認中の候補はそのまま残ります。</Text></div>}
      {!sweeping && note && <Alert color="yellow" title="一部しか探せていません" icon={<Icons.info size={IconSize.action} />}>{note}</Alert>}
      {created && <div className="discovery-created" role="status"><Icons.confirm size={IconSize.action} /><Text size="sm">{created.added ? `「${created.name}」に${formatNumber(created.added)}作品を足しました。` : `「${created.name}」を作りました。`}</Text><Button variant="subtle" size="compact-xs" onClick={() => navigate(`/collections/${created.id}`)}>開く</Button></div>}
      {rejected && <div className="discovery-notice" role="status"><Icons.info size={IconSize.action} /><Text size="sm">「{rejected.name}」の組合せを候補から外しました。</Text><Button variant="subtle" color="gray" size="compact-xs" disabled={busy} onClick={() => restore.mutate(rejected.id)}>元に戻す</Button></div>}
      {suggestionsQuery.isPending ? (
        <div className="discovery-empty" role="status"><Loader size="sm" /><Text c="dimmed">候補を読み込んでいます</Text></div>
      ) : suggestionsQuery.error ? (
        <Alert color="red" title="候補を読み込めません"><Stack gap="sm"><Text size="sm">{errorMessage(suggestionsQuery.error)}</Text><Button variant="light" size="compact-sm" onClick={() => suggestionsQuery.refetch()}>もう一度読み込む</Button></Stack></Alert>
      ) : suggestions.length === 0 ? (
        <div className="discovery-empty"><Icons.collection size={IconSize.hero} strokeWidth={1.3} /><Text fw={650}>{created || rejected ? "すべての候補を確認しました" : "読む順のあるまとまりを見つける"}</Text><Text size="sm" c="dimmed">「ライブラリから探す」で、保存した作品から候補を探します。</Text><Text size="xs" c="dimmed">採用するまで、コレクションは作成されません。</Text></div>
      ) : (
        <div className="discovery-workspace" data-detail={mobileDetail || undefined}>
          <aside className="discovery-sidebar" aria-label="まとまりの候補">
            <div className="discovery-sidebar__tools">
              <TextInput aria-label="候補を絞り込む" placeholder="題名・作者で絞り込む" value={search} onChange={(event) => setSearch(event.currentTarget.value)} leftSection={<Icons.search size={IconSize.menu} />} size="sm" disabled={busy} />
              <Group justify="space-between" gap="xs"><Text size="xs" c="dimmed">{showDeferred ? "保留中" : "候補"} {formatNumber(filtered.length)}件{!showDeferred && !term && inTrack.length > filtered.length ? `（ライブラリに ${formatNumber(inTrack.length)}件）` : ""}</Text>{!showDeferred && !term && inTrack.length > filtered.length && <Button variant="subtle" color="gray" size="compact-xs" disabled={busy} onClick={() => setSeed(Math.floor(Math.random() * 4294967296))}>別の候補を見る</Button>}<Button variant={showDeferred ? "light" : "subtle"} color="gray" size="compact-xs" disabled={busy} onClick={() => setShowDeferred((value) => !value)}>{showDeferred ? "候補に戻る" : `保留 ${formatNumber(deferredCount)}`}</Button></Group>
            </div>
            <ol className="discovery-candidates">
              {filtered.map((suggestion, index) => {
                const authors = [...new Set(suggestion.members.map((member) => member.authorName))];
                const sources = [...new Set(suggestion.members.map((member) => getProvider(member.source).label))];
                const discoveryScope = suggestion.members.some((m) => m.evidence.some((e) => e.kind === "unregistered")) ? "シリーズ未登録を含む" : suggestion.members.some((m) => m.evidence.some((e) => e.kind === "series_subset")) ? "シリーズ内の続き物" : null;
                const label = candidateLabel(suggestion, draftOf(suggestion)?.name);
                return <li key={suggestion.id}>
                  <button
                    ref={(element) => { if (element) candidateButtons.current.set(suggestion.id, element); else candidateButtons.current.delete(suggestion.id); }}
                    type="button" className="discovery-candidate" aria-current={selected?.id === suggestion.id ? "true" : undefined}
                    aria-label={`${suggestion.proposedName}、${suggestion.members.length}作品を確認`} disabled={busy} onClick={() => choose(suggestion.id)}
                    onKeyDown={(event) => {
                      const next = event.key === "ArrowDown" ? index + 1 : event.key === "ArrowUp" ? index - 1 : event.key === "Home" ? 0 : event.key === "End" ? filtered.length - 1 : null;
                      if (next === null || next < 0 || next >= filtered.length) return;
                      event.preventDefault(); setSelectedId(filtered[next].id); candidateButtons.current.get(filtered[next].id)?.focus();
                    }}
                  >
                    <span className="discovery-candidate__number">{String(index + 1).padStart(2, "0")}</span>
                    <span className="discovery-candidate__body"><span className="discovery-candidate__title">{label.title}</span>{label.note && <span className="discovery-candidate__meta">{label.note}</span>}<span className="discovery-candidate__meta">{formatNumber(suggestion.members.length)}作品 · {authors.join("、")}</span><span className="discovery-candidate__source">{sources.join(" / ")}{discoveryScope ? ` · ${discoveryScope}` : ""}{isEdited(suggestion) ? " · 直しかけ" : ""}</span></span>
                    <Icons.next size={IconSize.menu} className="discovery-candidate__arrow" />
                  </button>
                </li>;
              })}
            </ol>
            {filtered.length === 0 && <div className="discovery-sidebar__empty"><Text size="sm" c="dimmed">{term ? "一致する候補はありません。" : showDeferred ? "保留した候補はありません。" : deferredCount > 0 ? "残りの候補は保留中です。" : track === "sequence" ? "続き物の候補はありません。" : "テーマの候補はありません。"}</Text>{term && <Button variant="subtle" size="compact-sm" onClick={() => setSearch("")}>絞り込みを解除</Button>}</div>}
          </aside>
          <section className="discovery-detail" aria-label="選んだ候補の詳細">
            {selected && draft ? <SuggestionReview key={selected.id} suggestion={selected} draft={draft} busy={busy} accepting={accept.isPending} runtime={runtime} deferred={showDeferred} canNext={selectedIndex + 1 < filtered.length} namingAvailable={Boolean(engine)}
              onDraft={(change) => updateDraft(selected, change)} onAccept={(target) => accept.mutate({ suggestion: selected, draft, target })} onDefer={() => defer(selected)} onReject={() => confirmReject(selected, draft)}
              onNext={() => { const next = filtered[selectedIndex + 1]; if (next) setSelectedId(next.id); }} onBack={() => setMobileDetail(false)} onName={() => askModel.mutate(selected)}
            /> : <div className="discovery-empty"><Button className="discovery-mobile-back" variant="subtle" size="compact-sm" leftSection={<Icons.back size={IconSize.menu} />} onClick={() => setMobileDetail(false)}>候補の一覧へ</Button><Icons.collection size={IconSize.hero} strokeWidth={1.3} /><Text size="sm" c="dimmed">{showDeferred ? "保留した候補を、ここで引き続き確認できます。" : "候補を選ぶと、構成作品と読む順を確認できます。"}</Text></div>}
          </section>
        </div>
      )}
      {savedSearchIdeas.length > 0 && <div className="discovery-search-ideas"><Button variant="subtle" color="gray" size="compact-xs" onClick={() => setSavedSearchOpen((value) => !value)} rightSection={<Icons.expand size={IconSize.inline} />}>タグからライブラリを見る {formatNumber(savedSearchIdeas.length)}</Button><Collapse expanded={savedSearchOpen}><Group gap="xs" pt="xs">{savedSearchIdeas.map((idea) => <Tooltip key={idea.tag} label={idea.reason}><Button variant="default" size="compact-xs" onClick={() => navigate(`/library?tag=${encodeURIComponent(idea.tag)}`)}>{idea.tag} · {formatNumber(idea.workCount)}</Button></Tooltip>)}</Group></Collapse></div>}
    </div>
  );
}

function SuggestionReview({ suggestion, draft, busy, accepting, runtime, deferred, canNext, namingAvailable, onDraft, onAccept, onDefer, onReject, onNext, onBack, onName }: {
  suggestion: CollectionSuggestion; draft: ReviewDraft; busy: boolean; accepting: boolean; runtime: boolean; deferred: boolean; canNext: boolean; namingAvailable: boolean;
  onDraft: (change: (current: ReviewDraft) => ReviewDraft) => void;
  onAccept: (target?: SuggestionOverlap) => void; onDefer: () => void; onReject: () => void; onNext: () => void; onBack: () => void; onName: () => void;
}) {
  const [namesOpen, setNamesOpen] = useState(false);
  const [preview, setPreview] = useState<CollectionSuggestionMember | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);
  const members = useMemo(() => orderedMembers(suggestion, draft), [suggestion, draft]);
  const chosen = members.filter((member) => !draft.excluded.includes(memberKey(member)));
  const ordered = suggestion.collectionKind !== "unordered";
  const authors = [...new Set(members.map((member) => member.authorName))];
  const sources = [...new Set(members.map((member) => getProvider(member.source).label))];
  const move = (index: number, delta: number) => {
    const next = [...members]; const [member] = next.splice(index, 1); next.splice(index + delta, 0, member);
    onDraft((current) => ({ ...current, order: next.map(memberKey) })); setAnnouncement(`${member.title}を${index + delta + 1}番目へ移動しました`);
  };
  const otherNames = suggestion.nameOptions.filter((option) => option.name !== draft.name);
  const reviewNotes = [...new Set(members.flatMap((member) => member.evidence.filter((item) => ["series_subset", "edition_overlap", "order_conflict", "sequence_gap", "body_unconfirmed"].includes(item.kind)).map((item) => item.label)))];
  if (preview) return <ReaderPreview member={preview} onBack={() => { setPreview(null); window.requestAnimationFrame(() => headingRef.current?.focus()); }} />;

  return <>
    <div className="discovery-review__scroll">
      <Button className="discovery-mobile-back" variant="subtle" size="compact-sm" leftSection={<Icons.back size={IconSize.menu} />} onClick={onBack}>候補の一覧へ</Button>
      <header className="discovery-review__heading"><Group gap="xs"><Badge variant="light" color="gray" size="sm">{suggestion.track === "theme" ? "テーマ" : "続き物"}</Badge><Text size="xs" c="dimmed">{formatNumber(members.length)}作品 · {sources.join(" / ")}</Text></Group><h2 ref={headingRef} tabIndex={-1}>{suggestion.proposedName}</h2><Text size="sm" c="dimmed">{authors.join("、")}</Text></header>
      <div className="discovery-evidence"><Icons.link size={IconSize.action} /><div><Text size="xs" fw={650}>まとまりの手がかり</Text><Text size="sm">{suggestion.evidenceSummary || "作品の内容と並びを確認してください。"}</Text></div></div>
      {suggestion.overlaps.length > 0 && <section className="discovery-overlaps" aria-label="作品の重なるコレクション">
        <Text size="xs" fw={650}>すでにあるコレクションに足す<Text span inherit fw={400} c="dimmed">　今の並びは変えません</Text></Text>
        <ul>{suggestion.overlaps.slice(0, SHOWN_OVERLAPS).map((overlap) => {
          const fresh = newTo(overlap, chosen).length;
          return <li key={overlap.collection}>
            <div><Text size="sm" fw={600}>{overlap.name}</Text><Text size="xs" c="dimmed">{formatNumber(overlap.shared.length)}作品が入っています</Text></div>
            <Button variant="default" size="compact-sm" aria-label={fresh > 0 ? `「${overlap.name}」に${fresh}作品を足す` : `「${overlap.name}」に足す作品はありません`} disabled={!runtime || busy || fresh === 0} onClick={() => onAccept(overlap)}>{fresh > 0 ? `${formatNumber(fresh)}作品を足す` : "足す作品なし"}</Button>
          </li>;
        })}</ul>
        {suggestion.overlaps.length > SHOWN_OVERLAPS && <Text size="xs" c="dimmed">ほか{formatNumber(suggestion.overlaps.length - SHOWN_OVERLAPS)}件のコレクションにも入っています。</Text>}
      </section>}
      {reviewNotes.length > 0 && <div className="discovery-review-notes"><Text size="xs" fw={650}>確認しておきたいこと</Text><ul>{reviewNotes.map((note) => <li key={note}>{note}</li>)}</ul></div>}
      <section className="discovery-members-section" aria-label="構成作品の確認">
        <Group justify="space-between" align="baseline" gap="xs"><Text component="h3" size="sm" fw={700}>{ordered ? "読む順と構成作品" : "構成作品"}</Text><Text size="xs" c="dimmed">{formatNumber(chosen.length)} / {formatNumber(members.length)}作品を選択</Text></Group>
        <Text size="xs" c="dimmed" mt={4}>{ordered ? "チェックで選び、矢印で読む順を調整できます。" : "コレクションに入れる作品をチェックで選びます。"}</Text>
        <span className="visually-hidden" role="status" aria-live="polite">{announcement}</span>
        <ol className="discovery-members">
          {members.map((member, index) => {
            const key = memberKey(member); const included = !draft.excluded.includes(key);
            const evidence = [...new Set(member.evidence.filter((item) => !["series_subset", "edition_overlap", "order_conflict", "sequence_gap", "body_unconfirmed", "cross_source", "title_similarity", "content_link", "unregistered"].includes(item.kind)).map((item) => item.label).filter(Boolean))];
            return <li key={key} className="discovery-member" data-excluded={!included || undefined}>
              <div className="discovery-member__selection"><Checkbox checked={included} disabled={busy} aria-label={`${member.title}を含める`} onChange={() => onDraft((current) => ({ ...current, excluded: included ? [...current.excluded, key] : current.excluded.filter((value) => value !== key) }))} />{ordered && <span className="discovery-member__position" aria-label={`${index + 1}番目`}>{index + 1}</span>}</div>
              <div className="discovery-member__cover"><WorkCover work={{ ...member, coverUrl: shelfFileUrl(member.coverPath) }} variant="compact" /></div>
              <div className="discovery-member__body"><Text size="sm" fw={650} className="discovery-member__title">{member.title}</Text><div className="discovery-member__meta"><span>{getProvider(member.source).label}</span><span>{member.authorName}</span><span>{member.textLength > 0 ? `${formatNumber(member.textLength)}字` : "本文未取得"}</span></div>
                {evidence.length > 0 && <ul className="discovery-member__evidence">{evidence.slice(0, 2).map((label) => <li key={label}>{label}</li>)}</ul>}
                {evidence.length > 2 && <details className="discovery-member__more"><summary>ほかの根拠 {evidence.length - 2}件</summary><ul>{evidence.slice(2).map((label) => <li key={label}>{label}</li>)}</ul></details>}
                <Button variant="subtle" color="gray" size="compact-xs" className="discovery-member__preview" leftSection={<Icons.read size={IconSize.inline} />} disabled={busy || !member.work} onClick={() => setPreview(member)}>本文を確認</Button>
              </div>
              {ordered && <div className="discovery-member__order"><Tooltip label="一つ前へ"><ActionIcon variant="subtle" color="gray" aria-label={`${member.title}を一つ前へ`} disabled={busy || index === 0} onClick={() => move(index, -1)}><Icons.up size={IconSize.menu} /></ActionIcon></Tooltip><Tooltip label="一つ後へ"><ActionIcon variant="subtle" color="gray" aria-label={`${member.title}を一つ後へ`} disabled={busy || index === members.length - 1} onClick={() => move(index, 1)}><Icons.down size={IconSize.menu} /></ActionIcon></Tooltip></div>}
            </li>;
          })}
        </ol>
      </section>
      <section className="discovery-name" aria-label="コレクションの名前">
        <TextInput label="コレクション名" value={draft.name} onChange={(event) => { const value = event.currentTarget.value; onDraft((current) => ({ ...current, name: value })); }} disabled={busy} />
        <Group justify="space-between" gap="xs" mt={6}>{otherNames.length > 0 && <Button variant="subtle" color="gray" size="compact-xs" rightSection={<Icons.expand size={IconSize.inline} />} onClick={() => setNamesOpen((value) => !value)}>他の名前の案 {formatNumber(otherNames.length)}</Button>}<AssistLauncher size="sm" label="この候補で使えるAI機能" items={[{ id: "collection_naming", label: suggestion.nameOptions.some((option) => option.source === "llm") ? "名前案を作り直す" : "名前案を追加する", description: "候補作品の題名とタグから名前を考えます", enabled: namingAvailable && !busy, unavailableReason: namingAvailable ? "ほかの操作が終わるまで待ってください" : "設定でコレクション命名を有効にしてください", onSelect: onName }]} /></Group>
        <Collapse expanded={namesOpen}><div className="discovery-name-options">{otherNames.map((option) => <button type="button" key={`${option.source}-${option.name}`} disabled={busy} onClick={() => onDraft((current) => ({ ...current, name: option.name }))}><span>{option.name}</span><small>{option.label}{option.source === "llm" && option.modelId ? ` · ${option.modelId}` : ""}{option.source === "llm" && option.createdAt ? ` · ${new Date(option.createdAt).toLocaleDateString("ja-JP")}` : ""}</small></button>)}</div></Collapse>
      </section>
      <Button variant="subtle" color="gray" size="compact-xs" className="discovery-reject" disabled={!runtime || busy || chosen.length < 2} onClick={onReject}>この組合せを候補から外す</Button>
    </div>
    <footer className="discovery-review__actions"><div className="discovery-review__secondary"><Button variant="default" size="sm" disabled={busy} onClick={onDefer}>{deferred ? "保留を戻す" : "保留して次へ"}</Button><Tooltip label="保存せずに次の候補を確認"><ActionIcon variant="default" size={36} aria-label="次の候補" disabled={busy || !canNext} onClick={onNext}><Icons.next size={IconSize.nav} /></ActionIcon></Tooltip></div><Tooltip label={!runtime ? "プレビューではコレクションを作成できません" : chosen.length < 2 ? "2作品以上を選んでください" : !draft.name.trim() ? "コレクション名を入力してください" : "この順序でコレクションを作成"}><Button size="sm" leftSection={<Icons.confirm size={IconSize.menu} />} loading={accepting} disabled={!runtime || busy || chosen.length < 2 || !draft.name.trim()} onClick={() => onAccept()}>{formatNumber(chosen.length)}作品で作る</Button></Tooltip></footer>
  </>;
}

function ReaderPreview({ member, onBack }: { member: CollectionSuggestionMember; onBack: () => void }) {
  const [page, setPage] = useState(0);
  const [knownPageCount, setKnownPageCount] = useState(1);
  const contentRef = useRef<HTMLDivElement>(null);
  const content = useQuery({
    queryKey: ["collection-preview", member.work, page],
    queryFn: async () => {
      // 読む画面と同じ HTML を平文にして見せる。
      const shelfPage = await shelfContent(member.work!, null, page);
      return { ...shelfPage, plainText: htmlText(shelfPage.html) };
    },
    enabled: Boolean(member.work),
    staleTime: 60_000,
  });
  useEffect(() => { if (content.data) setKnownPageCount(content.data.pageCount); }, [content.data]);
  const pageCount = content.data?.pageCount ?? knownPageCount;
  const changePage = (next: number) => { setPage(next); contentRef.current?.scrollTo({ top: 0 }); };
  return <div className="discovery-preview">
    <header className="discovery-preview__heading"><Button variant="subtle" size="compact-sm" leftSection={<Icons.back size={IconSize.menu} />} onClick={onBack}>候補の確認に戻る</Button><Text size="sm" fw={650}>{member.title}</Text><Text size="xs" c="dimmed">{getProvider(member.source).label} · {member.authorName}</Text></header>
    <div ref={contentRef} className="discovery-preview__content" tabIndex={0} aria-label="作品の本文">{content.isPending ? <div className="discovery-empty" role="status"><Loader size="sm" /><Text size="sm" c="dimmed">本文を読み込んでいます</Text></div> : content.error ? <Alert color="red" title="本文を読み込めません"><Text size="sm">{errorMessage(content.error)}</Text><Button variant="subtle" size="compact-sm" onClick={() => content.refetch()}>もう一度読み込む</Button></Alert> : content.data?.plainText.trim() ? <div className="discovery-preview__text">{content.data.plainText}</div> : <div className="discovery-empty"><Text size="sm" c="dimmed">この作品の本文は保存されていません。</Text></div>}</div>
    <footer className="discovery-preview__actions"><Group gap={4}><Button variant="subtle" size="compact-xs" disabled={page === 0 || content.isPending} onClick={() => changePage(0)}>冒頭</Button><Button variant="subtle" size="compact-xs" disabled={page === pageCount - 1 || content.isPending} onClick={() => changePage(pageCount - 1)}>末尾</Button></Group><Group gap="xs"><ActionIcon variant="default" aria-label="本文の前のページ" disabled={page === 0 || content.isPending} onClick={() => changePage(page - 1)}><Icons.previous size={IconSize.menu} /></ActionIcon><Text size="xs" c="dimmed" aria-live="polite">{page + 1} / {pageCount}</Text><ActionIcon variant="default" aria-label="本文の次のページ" disabled={page + 1 >= pageCount || content.isPending} onClick={() => changePage(page + 1)}><Icons.next size={IconSize.menu} /></ActionIcon></Group></footer>
  </div>;
}
