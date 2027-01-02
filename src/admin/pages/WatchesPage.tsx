import { Fragment, useRef } from "react";
import { Button, NativeSelect, SegmentedControl, Skeleton, Switch, TextInput } from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatFreshness } from "@shared/format";
import { MoreLink } from "@shared/ui/MoreLink";
import { ProviderGlyph } from "@shared/ui/ProviderMark";
import { EmptyState } from "@/components/AsyncState";
import { formatNumber } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { getProvider } from "@/lib/providers";
import { FAILING_STREAK } from "@/lib/watchHealth";
import { adminApi, type AdminWatch } from "../api";
import type { AdminPage } from "../format";
import { useEntryState } from "../keepPlace";
import { LoadFailed, PageHead, showFailure, useStatus } from "../shared";

const KINDS = [{ value: "all", label: "すべて" }, { value: "author", label: "作者" }, { value: "series", label: "シリーズ" }, { value: "off", label: "オフ" }, { value: "failing", label: "確認に失敗" }];
/** はじめに並べる数。全部は「すべて表示」で出す。 */
const SHOWN = 100;

const failing = (watch: AdminWatch) => watch.watching && watch.errors >= FAILING_STREAK;
const keyOf = (watch: AdminWatch) => `${watch.kind}-${watch.source}-${watch.sourceKey}`;
const checked = (watch: AdminWatch) => watch.checkedAt === null ? "まだ確認していません" : formatFreshness(new Date(watch.checkedAt));
const inKind = (kind: string) => (watch: AdminWatch) => kind === "all" || (kind === "off" ? !watch.watching : kind === "failing" ? failing(watch) : watch.kind === kind);

/** 空白の無い英数字の名前は、語の途中でなく区切りの記号の後で折り返す。 */
const breakable = (name: string) => name.split(/(?<=[_.-])/).map((part, index) => <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>);

export const useWatches = () => useQuery({ queryKey: ["watches"], queryFn: adminApi.watches });

/** 監視中の数。「作者 320人・シリーズ 17件」。 */
export function watchCount(watches: AdminWatch[]): string {
  const on = (kind: AdminWatch["kind"]) => watches.filter((watch) => watch.watching && watch.kind === kind).length;
  const authors = on("author");
  const series = on("series");
  if (authors + series === 0) return watches.length === 0 ? "監視している相手はいません" : "すべてオフです";
  return [authors > 0 && `作者 ${formatNumber(authors)}人`, series > 0 && `シリーズ ${formatNumber(series)}件`].filter(Boolean).join("・");
}

/** サーバーが確かめる作者とシリーズの入切。自動保存の「確認する相手」から開く。 */
export function WatchesPage({ go }: { go: (page: AdminPage) => void }) {
  const client = useQueryClient();
  const updates = useStatus().data?.updates;
  const watches = useWatches();
  const [kind, setKind] = useEntryState<string>("watchKind", "all");
  const [word, setWord] = useEntryState<string>("watchWord", "");
  const [all, setAll] = useEntryState<boolean>("allWatches", false);
  const queue = useRef(Promise.resolve());
  const waiting = useRef(0);

  const listed = watches.data ?? [];
  const needle = word.trim().toLowerCase();
  const found = listed.filter((watch) => inKind(kind)(watch) && watch.name.toLowerCase().includes(needle));

  /** 押した所をすぐに変え、続けて押した分は順に送る。全部送り終えてから読み直し、途中の値で戻さない。 */
  const turn = (target: AdminWatch, watching: boolean) => {
    const set = (on: boolean) => client.setQueryData<AdminWatch[]>(["watches"], (current) => current?.map((watch) => keyOf(watch) === keyOf(target) ? { ...watch, watching: on } : watch));
    waiting.current += 1;
    void client.cancelQueries({ queryKey: ["watches"] });
    set(watching);
    queue.current = queue.current.then(async () => {
      try {
        await adminApi.setWatch({ kind: target.kind, source: target.source, sourceKey: target.sourceKey, watching });
      } catch (error) {
        showFailure(error);
        set(!watching);
      }
      waiting.current -= 1;
      if (waiting.current === 0) await client.invalidateQueries({ queryKey: ["watches"] }).catch(() => undefined);
    });
  };

  const filtered = kind !== "all" || needle !== "";
  return (
    <>
      <PageHead
        title="更新監視"
        status={watches.data ? watchCount(watches.data) : watches.isError ? "一覧を読み込めませんでした" : "一覧を読み込んでいます"}
        sub={updates?.available && !updates.enabled ? "自動保存がオフの間は、確認しません" : undefined}
        actions={<Button variant="default" leftSection={<Icons.back size={IconSize.menu} />} onClick={() => go("autosave")}>自動保存に戻る</Button>}
      />
      {watches.isPending ? <Skeleton height={400} radius="lg" mt={24} /> : watches.isError && !watches.data ? <LoadFailed query={watches} /> : listed.length === 0
        ? <EmptyState icon={Icons.updates} title="監視している相手はいません" description="アプリで作者やシリーズの更新監視をオンにすると、ここに並びます。" />
        : <>
          <div className="adm-toolbar">
            <SegmentedControl data-only-wide value={kind} onChange={setKind} data={KINDS} aria-label="表示する相手" />
            <div data-only-narrow><NativeSelect value={kind} onChange={(event) => setKind(event.currentTarget.value)} data={KINDS} aria-label="表示する相手" /></div>
            <TextInput className="adm-search" type="search" aria-label="名前で絞り込む" placeholder="名前で絞り込む" leftSection={<Icons.search size={IconSize.menu} />} value={word} onChange={(event) => setWord(event.currentTarget.value)} />
          </div>
          {found.length === 0
            ? <EmptyState icon={Icons.search} title="条件に合う相手がいません" description="名前か、表示する相手を変えてください。" action={filtered && <Button variant="default" onClick={() => { setKind("all"); setWord(""); }}>条件をすべて解除</Button>} />
            : (
              <table className="adm-table" aria-label="更新監視">
                <thead><tr><th>名前</th><th data-only-wide>種類</th><th className="adm-end" data-only-wide>最後の更新</th><th className="adm-end" data-only-wide>最後の確認</th><th className="adm-switch">監視</th></tr></thead>
                <tbody>
                  {(all ? found : found.slice(0, SHOWN)).map((watch) => {
                    const provider = getProvider(watch.source);
                    const label = watch.kind === "author" ? "作者" : "シリーズ";
                    return (
                      <tr key={keyOf(watch)}>
                        <td data-tone={watch.watching ? undefined : "dim"}>
                          <span className="adm-watch"><span role="img" aria-label={provider.label}><ProviderGlyph provider={provider.id} /></span><b>{breakable(watch.name)}</b></span>
                          {failing(watch) && <small className="adm-bad">{watch.errors}回続けて確認に失敗しています</small>}
                          <small data-only-narrow>{label}・{watch.checkedAt === null ? checked(watch) : `最後の確認 ${checked(watch)}`}</small>
                        </td>
                        <td className="adm-num" data-only-wide data-tone="dim">{label}</td>
                        <td className="adm-end" data-only-wide>{watch.foundAt === null ? "—" : formatFreshness(new Date(watch.foundAt))}</td>
                        <td className="adm-end" data-only-wide>{checked(watch)}</td>
                        <td className="adm-switch"><Switch aria-label={`${watch.name}の更新監視`} checked={watch.watching} onChange={(event) => turn(watch, event.currentTarget.checked)} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          {!all && found.length > SHOWN && <div className="adm-more"><MoreLink lead={<Icons.expand size={IconSize.inline} aria-hidden />} onClick={() => setAll(true)}>残り{formatNumber(found.length - SHOWN)}件も表示</MoreLink></div>}
        </>}
    </>
  );
}
