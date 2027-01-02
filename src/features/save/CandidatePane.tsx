import { MoreLink } from "@shared/ui/MoreLink";
import type { ReactNode } from "react";
import { ActionIcon, Badge, Button, Checkbox, NumberInput, Progress, ScrollArea, SegmentedControl, Switch, Text, Tooltip } from "@mantine/core";
import { DangerButton } from "@/components/DangerButton";
import type { SidebarItem } from "@/features/browser/downloadCandidates";
import { formatNumber } from "@/lib/format";
import { Icons, IconSize, type LucideIcon } from "@/lib/icons";
import { CandidateRow } from "./CandidateRow";
import { FollowedUsersList, type FollowedUserRow } from "./FollowedUsersList";
import { listReadLabel, MAX_LIST_INTERVAL_SECONDS, MAX_LIST_PAGE_NUMBER, MAX_LIST_PAGES, MIN_LIST_INTERVAL_SECONDS, type ListReadOptions } from "@shared/pageListReader";
import { isPendingSave, isSelectableItem } from "./saveJobRows";

/** 候補が一つも無いときに、列の真ん中へ出す案内。 */
export interface CandidateNotice {
  icon: LucideIcon;
  tone?: "bad";
  title: string;
  description: string;
  action?: { label: string; onClick: () => void };
}

/** 保存の状態の一行。 */
export interface SaveNote {
  tone: "ok" | "warn" | "bad" | "quiet";
  text: string;
  link: { label: string; onClick: () => void };
}

export function CandidatePane({ items, stale, onToggle, onToggleAll, notice, followed, analysis, options, summary, onCollapse, saving, note, save }: {
  items: SidebarItem[];
  /** 候補を取得したページから、別のページへ移っている。 */
  stale: boolean;
  onToggle: (id: string) => void;
  onToggleAll: (selected: boolean) => void;
  notice: CandidateNotice;
  /** フォロー一覧を開いているときの、読み取った作者。候補の代わりに出す。 */
  followed: {
    rows: FollowedUserRow[];
    adding: boolean;
    person: string;
    onToggle: (userId: string, selected: boolean) => void;
    onToggleAll: (selected: boolean) => void;
    onAdd: () => void;
  } | null;
  analysis: {
    label: string;
    running: boolean;
    disabled: boolean;
    onStart: () => void;
    /** 続きのページを読んでいる間の進み具合。 */
    pages: { page: number; pages: number; works: number; unit: string } | null;
    onStop: () => void;
  };
  /** 続きのページを読めるときだけ渡す。 */
  options: {
    value: ListReadOptions;
    raw: ListReadOptions;
    known: string;
    opened: boolean;
    onOpened: (opened: boolean) => void;
    onChange: (patch: Partial<ListReadOptions>) => void;
  } | null;
  /** 開いているページで何ができるか。 */
  summary: string;
  onCollapse: () => void;
  saving: { text: string; current: number; total: number; canceling: boolean; onCancel: () => void } | null;
  note: SaveNote;
  save: { label: string; disabled: boolean; onStart: () => void };
}) {
  const selectable = items.filter(isSelectableItem);
  const pending = items.filter(isPendingSave).length;
  const saved = items.filter((item) => item.status === "success" || item.status === "skipped").length;
  const addable = followed?.rows.filter((row) => !row.watched) ?? [];
  const adding = addable.filter((row) => row.selected).length;
  const watched = (followed?.rows.length ?? 0) - addable.length;
  const total = followed ? followed.rows.length : items.length;
  const chosen = followed ? adding : pending;
  const choosable = followed ? addable.length : selectable.length;
  const locked = followed ? followed.adding : Boolean(saving);
  const counts = followed
    ? [chosen > 0 && `${formatNumber(chosen)}人を選択中`, watched > 0 && `監視中 ${formatNumber(watched)}人`]
    : [chosen > 0 && `${formatNumber(chosen)}作品を選択中`, saved > 0 && `保存済み ${formatNumber(saved)}作品`];
  const isStale = stale && !followed;
  return (
    <div className="candidate-panel">
      <div className="candidate-panel__head">
        <div className="candidate-panel__title">
          <div className="candidate-panel__name">
            <h2>{followed ? followed.person : "候補"}{total > 0 && ` ${formatNumber(total)}${followed ? "人" : "作品"}`}</h2>
            {/* 印は候補の見出しに付ける。帯を一段挟むと、ページを移るたびに列が上下に動く。 */}
            {isStale && (
              <Tooltip label="候補を取得したページから移動しています" multiline w={220}>
                <Badge color="yellow" variant="light" size="sm" role="status">前のページの候補</Badge>
              </Tooltip>
            )}
          </div>
          <Text size="xs" c="dimmed" className="line-clamp-1">{summary}</Text>
        </div>
        {options && (
          <Tooltip label="読み取りの設定">
            <ActionIcon variant={options.opened ? "light" : "subtle"} color="gray" aria-label="読み取りの設定" aria-expanded={options.opened} disabled={Boolean(analysis.pages)} onClick={() => options.onOpened(!options.opened)}>
              <Icons.settings size={IconSize.action} />
            </ActionIcon>
          </Tooltip>
        )}
        <Tooltip label="保存候補をたたむ">
          <ActionIcon variant="subtle" color="gray" aria-label="保存候補をたたむ" onClick={onCollapse}>
            <Icons.panelClose size={IconSize.action} />
          </ActionIcon>
        </Tooltip>
      </div>
      <div className="candidate-panel__get">
        {/* 候補がそろった後の主な操作は下の「保存」。取り直しを頼むときだけ、このボタンを目立たせる。 */}
        <Button
          fullWidth
          variant={isStale ? "light" : total > 0 ? "default" : "filled"}
          color={isStale ? "yellow" : undefined}
          leftSection={isStale ? <Icons.retry size={IconSize.menu} /> : <Icons.search size={IconSize.menu} />}
          loading={analysis.running}
          disabled={analysis.disabled}
          onClick={analysis.onStart}
        >
          {analysis.label}
        </Button>
        {analysis.pages && (
          <div className="candidate-panel__reading">
            <Text size="xs" c="dimmed" role="status">{analysis.pages.page} / {analysis.pages.pages}ページ・{formatNumber(analysis.pages.works)}{analysis.pages.unit}</Text>
            <DangerButton size="compact-xs" onClick={analysis.onStop}>中止</DangerButton>
          </div>
        )}
        {options?.opened && !analysis.pages && <ListOptions {...options} />}
      </div>
      {total > 0 && (
        <div className="candidate-panel__bar">
          <Checkbox
            size="sm"
            label="すべて選択"
            checked={choosable > 0 && chosen === choosable}
            indeterminate={chosen > 0 && chosen < choosable}
            disabled={!choosable || locked}
            onChange={() => (followed ? followed.onToggleAll : onToggleAll)(chosen < choosable)}
          />
          <span>{counts.filter(Boolean).join("・")}</span>
        </div>
      )}
      <ScrollArea flex={1} type="auto" className="candidate-list" data-stale={isStale || undefined}>
        {followed
          ? <FollowedUsersList rows={followed.rows} disabled={followed.adding} onToggle={followed.onToggle} />
          : items.length > 0
            ? items.map((item) => <CandidateRow key={item.id} item={item} disabled={Boolean(saving)} onToggle={onToggle} />)
            : !analysis.running && <Notice {...notice} />}
      </ScrollArea>
      <div className="candidate-panel__foot">
        <div className="candidate-panel__note" data-tone={saving ? undefined : note.tone}>
          {saving ? <SaveProgress {...saving} /> : <SaveNoteLine {...note} />}
        </div>
        {saving ? (
          // 押したことが返らないボタンは、押せなかったのと同じ。
          // 実際に止まるのは次の切れ目でも、返事はその場で返す。
          <DangerButton fullWidth size="md" loading={saving.canceling} disabled={saving.canceling} onClick={saving.onCancel}>
            {saving.canceling ? "中止しています" : "中止"}
          </DangerButton>
        ) : followed ? (
          <Button fullWidth size="md" loading={followed.adding} disabled={!adding} onClick={followed.onAdd}>
            {adding ? `${formatNumber(adding)}人を監視対象に追加` : "監視対象に追加"}
          </Button>
        ) : (
          <Button fullWidth size="md" disabled={save.disabled} onClick={save.onStart}>{save.label}</Button>
        )}
      </div>
    </div>
  );
}

function SaveNoteLine({ tone, text, link }: SaveNote) {
  const Icon = tone === "ok" ? Icons.confirm : tone === "bad" ? Icons.error : tone === "warn" ? Icons.warning : null;
  return (
    <>
      {Icon && <Icon size={IconSize.menu} aria-hidden />}
      <span className="candidate-panel__note-text line-clamp-2">{text}</span>
      <MoreLink onClick={link.onClick}>{link.label}</MoreLink>
    </>
  );
}

function SaveProgress({ text, current, total, canceling }: { text: string; current: number; total: number; canceling: boolean }) {
  return (
    <div className="candidate-panel__progress" role="status" aria-live="polite">
      <div>
        <span className="line-clamp-1">{canceling ? `中止しています… ${text}` : text}</span>
        <span>{current}/{total}</span>
      </div>
      <Progress value={total > 0 ? (current / total) * 100 : 0} animated={!canceling} color={canceling ? "gray" : undefined} aria-label={`保存進捗 ${current}/${total}`} />
    </div>
  );
}

function ListOptions({ value, raw, known, onChange }: { value: ListReadOptions; raw: ListReadOptions; known: string; onChange: (patch: Partial<ListReadOptions>) => void }) {
  // 打ち終えたら、実際に読む区間に書き直す。始まりより前の終わりや、上限を超えた区間を残さない。
  const settleRange = () => onChange({ from: value.from, to: value.to });
  return (
    <div className="candidate-panel__options">
      <SegmentedControl fullWidth size="xs" aria-label="読み取る範囲" value={value.range ? "range" : "here"} onChange={(next) => onChange({ range: next === "range" })} data={[{ value: "here", label: "表示中のページから" }, { value: "range", label: "ページを指定" }]} />
      {value.range ? <OptionRow label="ページ">
        <span className="candidate-panel__range">
          <NumberInput size="xs" w={62} aria-label="最初のページ" hideControls min={1} max={MAX_LIST_PAGE_NUMBER} allowDecimal={false} clampBehavior="blur" value={raw.from ?? value.from} onChange={(from) => onChange({ from: Number(from) })} onBlur={settleRange} />
          <span aria-hidden>〜</span>
          <NumberInput size="xs" w={62} aria-label="最後のページ" hideControls min={1} max={MAX_LIST_PAGE_NUMBER} allowDecimal={false} clampBehavior="blur" value={raw.to ?? value.to} onChange={(to) => onChange({ to: Number(to) })} onBlur={settleRange} />
        </span>
      </OptionRow> : <OptionRow label="ページ数">
        <NumberInput size="xs" w={92} aria-label="ページ数" suffix="ページ" hideControls min={1} max={MAX_LIST_PAGES} allowDecimal={false} clampBehavior="blur" value={raw.pages} onChange={(pages) => onChange({ pages: Number(pages) })} />
      </OptionRow>}
      <OptionRow label="ページごとの間隔">
        <NumberInput size="xs" w={92} aria-label="間隔（秒）" suffix="秒" hideControls min={MIN_LIST_INTERVAL_SECONDS} max={MAX_LIST_INTERVAL_SECONDS} allowDecimal={false} clampBehavior="blur" value={raw.intervalSeconds} onChange={(intervalSeconds) => onChange({ intervalSeconds: Number(intervalSeconds) })} />
      </OptionRow>
      {!value.range && <OptionRow label={`${known}だけのページで止める`}>
        <Switch size="sm" aria-label={`${known}だけのページで止める`} checked={value.stopAtSaved} onChange={(event) => onChange({ stopAtSaved: event.currentTarget.checked })} />
      </OptionRow>}
      <Text size="xs" c="dimmed">
        {listReadLabel(value)
          ? "ブラウザでログイン中のアカウントで別のページを開くので、その分の通信が増えます。保存は取得用の接続で行います。"
          : "手で次のページへ進んで読み取っても、候補に足していきます。"}
      </Text>
    </div>
  );
}

function OptionRow({ label, children }: { label: string; children: ReactNode }) {
  return <div className="candidate-panel__option"><span>{label}</span>{children}</div>;
}

function Notice({ icon: Icon, tone, title, description, action }: CandidateNotice) {
  return (
    <div className="candidate-panel__notice" data-tone={tone}>
      <Icon size={IconSize.feature} aria-hidden />
      <h3>{title}</h3>
      <p>{description}</p>
      {action && <Button onClick={action.onClick}>{action.label}</Button>}
    </div>
  );
}
