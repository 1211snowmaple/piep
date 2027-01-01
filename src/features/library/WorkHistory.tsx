import { useState, type ReactNode } from "react";
import { ActionIcon, Alert, Badge, Button, Menu, Stack, Text, Tooltip, UnstyledButton } from "@mantine/core";
import { modals } from "@mantine/modals";
import { useQuery } from "@tanstack/react-query";
import { useAppNavigate } from "@/app/router";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { RevisionDiff } from "@/components/RevisionDiff";
import { RevisionMetadataDiff } from "@/components/RevisionMetadataDiff";
import { formatFreshness, formatNumber, formatDateTime } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { shelfCompareEdit, shelfRevisionSnapshot, type ShelfEditChange, type ShelfEditHistory, type ShelfEditorRevision, type ShelfVersion, type ShelfWork } from "@/services/shelfApi";
import { previewPendingRevisionCommand, type PendingRevision } from "@/services/updateJobApi";

/** 比べる物。版は選んだ版と一つ前、編集は選んだ編集とその基準の版を並べる。 */
type Choice = { kind: "pending" } | { kind: "version"; snapshot: string } | { kind: "edit"; edit: string };
type EditRole = "active" | "draft" | "archived";

export function revisionDate(revision: ShelfEditorRevision): string {
  return formatDateTime(revision.createdAt);
}

const at = (milliseconds: number) => formatDateTime(milliseconds);

function VersionRow({ title, badge, note, active, onClick }: { title: string; badge?: ReactNode; note: ReactNode; active: boolean; onClick: () => void }) {
  return (
    <UnstyledButton className="version-row" data-active={active || undefined} aria-pressed={active} onClick={onClick}>
      <span className="version-row__head"><b>{title}</b>{badge}</span>
      <span className="version-row__note">{note}</span>
    </UnstyledButton>
  );
}

/** 作品の画面の「履歴」。左に保存した版と編集版、右に選んだ物の変更。 */
export function WorkHistory({ work, versions, pendingRevision, editHistory, changing, onChange, onRevert, onContent, onOriginal, readOnly, checking, onCheck }: {
  work: ShelfWork;
  /** 新しい順。 */
  versions: ShelfVersion[];
  pendingRevision: PendingRevision | null;
  editHistory: ShelfEditHistory | undefined;
  /** 変えている途中の編集の操作。 */
  changing: string | null;
  onChange: (key: string, change: ShelfEditChange, done: string, failed: string) => void;
  onRevert: () => void;
  onContent: (snapshot: string | null) => void;
  onOriginal: (snapshot: string) => void;
  readOnly: boolean;
  checking: boolean;
  onCheck: () => void;
}) {
  const navigate = useAppNavigate();
  const [choice, setChoice] = useState<Choice | null>(null);
  const archived = editHistory?.archived ?? [];
  const edits: { role: EditRole; revision: ShelfEditorRevision }[] = [
    ...(editHistory?.active ? [{ role: "active" as const, revision: editHistory.active }] : []),
    ...(editHistory?.draft ? [{ role: "draft" as const, revision: editHistory.draft }] : []),
    ...archived.map((revision) => ({ role: "archived" as const, revision })),
  ];
  const current = versions.find((version) => version.snapshot === work.snapshot_id) ?? versions[0] ?? null;
  // 選んだ物が一覧から消えたら（外した編集版など）、最初の並びへ戻る。
  const chosenEdit = choice?.kind === "edit" ? edits.find((item) => item.revision.id === choice.edit) ?? null : null;
  const unchosen = choice === null || (choice.kind === "edit" && !chosenEdit);
  const showPending = pendingRevision !== null && (unchosen || choice.kind === "pending");
  // 何も選んでいなければ、いま読んでいる物を見せる。編集を反映していれば、その編集版。
  const edit = chosenEdit ?? (unchosen && !showPending ? edits.find((item) => item.role === "active") ?? null : null);
  // 未保存の改稿を比べるときは、保存済みの現在の版を手前に置く。
  const selected = edit ? null : showPending ? current : versions.find((version) => choice?.kind === "version" && version.snapshot === choice.snapshot) ?? versions[0] ?? null;
  const edited = work.edit_id !== null;

  const confirmRestore = (revision: ShelfEditorRevision) => modals.openConfirmModal({
    title: "この編集版をもう一度反映しますか？",
    children: <Text size="sm">読書画面とEPUBは、{revisionDate(revision)}の編集版を使うようになります。{editHistory?.active ? "いま反映している編集版は、ここに残ります。" : ""}</Text>,
    labels: { confirm: "反映する", cancel: "キャンセル" },
    onConfirm: () => onChange(`restore-${revision.id}`, { kind: "restore", edit: revision.id }, "編集版を反映しました", "編集版を反映できません"),
  });
  // 一覧から外す。封をした版は棚に残るが、ここからはもう反映できない。
  const confirmForget = (revision: ShelfEditorRevision | null) => modals.openConfirmModal({
    title: revision ? "この編集版を一覧から外しますか？" : `以前の編集版を${formatNumber(archived.length)}件すべて一覧から外しますか？`,
    children: <Text size="sm">{revision ? `${revisionDate(revision)}の編集版を一覧から外します。` : ""}外した編集版は、ここからはもう反映できません。取り込んだ本文と、いま反映している編集版・下書きは残ります。</Text>,
    labels: { confirm: "外す", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => revision
      ? onChange(`forget-${revision.id}`, { kind: "forget", edit: revision.id }, "編集版を一覧から外しました", "編集版を外せません")
      : onChange("forget-all", { kind: "forget_all" }, "以前の編集版を一覧から外しました", "編集版を外せません"),
  });

  const editRow = ({ role, revision }: { role: EditRole; revision: ShelfEditorRevision }) => (
    <VersionRow
      key={revision.id}
      title={role === "active" ? "編集版" : role === "draft" ? "下書き" : `第${revision.baseVersion}版をもとに`}
      badge={role === "active" ? <Badge size="xs" color="piep">現在</Badge> : role === "draft" ? <Badge size="xs" color="yellow" variant="light">未反映</Badge> : undefined}
      note={<>{role !== "archived" && `第${revision.baseVersion}版をもとに・`}{revisionDate(revision)}</>}
      active={edit?.revision.id === revision.id}
      onClick={() => setChoice({ kind: "edit", edit: revision.id })}
    />
  );
  return (
    <div className="history-layout">
      <nav className="history-layout__versions" aria-label="保存した版">
        <div className="version-list">
          {pendingRevision && <VersionRow title="取得元の改稿" badge={<Badge size="xs" color="yellow">未保存</Badge>} note={`${formatFreshness(pendingRevision.foundAt)}に検出`} active={showPending} onClick={() => setChoice({ kind: "pending" })} />}
          {edits.filter((item) => item.role !== "archived").map(editRow)}
          {versions.map((version) => (
            <VersionRow
              key={version.snapshot}
              title={`第${version.version}版`}
              badge={version.snapshot === current?.snapshot ? <Badge size="xs" variant={edited ? "light" : "filled"}>{edited ? "取得元の最新版" : "現在"}</Badge> : undefined}
              note={<>{at(version.saved_at)}{version.text_length !== null && `・${formatNumber(version.text_length)}字`}</>}
              active={!showPending && selected?.snapshot === version.snapshot}
              onClick={() => setChoice({ kind: "version", snapshot: version.snapshot })}
            />
          ))}
        </div>
        {archived.length > 0 && <>
          <div className="history-layout__heading">
            <Text size="sm" fw={700}>以前の編集版</Text>
            <Text size="xs" c="dimmed">{formatNumber(archived.length)}件</Text>
            <Menu position="bottom-end" withinPortal>
              <Menu.Target><Tooltip label="以前の編集版の操作"><ActionIcon variant="subtle" color="gray" size={28} aria-label="以前の編集版の操作" loading={changing === "forget-all"}><Icons.more size={IconSize.menu} /></ActionIcon></Tooltip></Menu.Target>
              <Menu.Dropdown><Menu.Item color="red" leftSection={<Icons.delete size={IconSize.menu} />} onClick={() => confirmForget(null)}>すべて外す</Menu.Item></Menu.Dropdown>
            </Menu>
          </div>
          <div className="version-list">{edits.filter((item) => item.role === "archived").map(editRow)}</div>
        </>}
      </nav>
      <div className="version-preview">
        {edit
          ? <EditChanges
              key={edit.revision.id}
              workId={work.id}
              revision={edit.revision}
              role={edit.role}
              actions={edit.role === "active" ? <>
                <Button size="xs" variant="default" leftSection={<Icons.undo size={IconSize.menu} />} loading={changing === "revert"} onClick={onRevert}>取り込んだ本文に戻す</Button>
                <Button size="xs" variant="default" leftSection={<Icons.edit size={IconSize.menu} />} onClick={() => navigate(`/editor/${work.id}`)}>編集</Button>
              </> : edit.role === "draft"
                ? <Button size="xs" variant="default" leftSection={<Icons.edit size={IconSize.menu} />} onClick={() => navigate(`/editor/${work.id}`)}>編集画面で開く</Button>
                : <>
                  <DangerButton size="xs" loading={changing === `forget-${edit.revision.id}`} onClick={() => confirmForget(edit.revision)}>一覧から外す</DangerButton>
                  <Button size="xs" variant="default" loading={changing === `restore-${edit.revision.id}`} onClick={() => confirmRestore(edit.revision)}>もう一度反映</Button>
                </>}
            />
          : !selected
            ? <Alert color="gray">保存した版がありません。</Alert>
            : showPending
              ? <PendingChanges workId={work.id} base={selected} note={edited ? "保存しても編集版の表示は変わりません" : undefined} />
              : <VersionChanges
                  key={selected.snapshot}
                  workId={work.id}
                  selected={selected}
                  previous={versions.find((version) => version.version < selected.version) ?? null}
                  onContent={() => onContent(selected.snapshot === current?.snapshot && !edited ? null : selected.snapshot)}
                  onOriginal={() => onOriginal(selected.snapshot)}
                  single={versions.length === 1 ? { lastCheckedAt: work.lastCheckedAt, readOnly, checking, onCheck } : null}
                />}
      </div>
    </div>
  );
}

function useSnapshot(workId: string, version: ShelfVersion | null) {
  return useQuery({
    queryKey: ["shelf-revision-snapshot", workId, version?.snapshot],
    queryFn: () => shelfRevisionSnapshot(workId, version!.snapshot),
    enabled: Boolean(version),
  });
}

/** 保存済みの現在の版と、まだ保存していない取得元の改稿。 */
function PendingChanges({ workId, base, note }: { workId: string; base: ShelfVersion; note?: string }) {
  const navigate = useAppNavigate();
  const before = useSnapshot(workId, base);
  const after = useQuery({ queryKey: ["pending-revision-preview", workId], queryFn: () => previewPendingRevisionCommand(workId), staleTime: 0 });
  if (before.isLoading || after.isLoading) return <LoadingState label="変更内容を読み込んでいます" />;
  if (before.error || after.error) return <ErrorState error={before.error ?? after.error} retry={() => { void before.refetch(); void after.refetch(); }} />;
  return <RevisionDiff
    beforeVersion={base.version}
    afterVersion={base.version + 1}
    beforeLabel={`保存済みの第${base.version}版`}
    afterLabel="取得元の改稿（未保存）"
    beforeText={before.data?.text ?? ""}
    beforeMetadata={before.data?.metadata}
    afterMetadata={after.data?.metadata}
    afterText={after.data?.text ?? ""}
    note={note}
    actions={<Button size="xs" variant="default" onClick={() => navigate("/updates")}>新作・改稿の画面で保存</Button>}
  />;
}

/** 選んだ版と、その一つ前の版。 */
function VersionChanges({ workId, selected, previous, onContent, onOriginal, single }: {
  workId: string;
  selected: ShelfVersion;
  previous: ShelfVersion | null;
  onContent: () => void;
  onOriginal: () => void;
  /** 版が一つだけのとき。比べる相手が無いので、本文の代わりに次にできることを出す。 */
  single: { lastCheckedAt: number | null; readOnly: boolean; checking: boolean; onCheck: () => void } | null;
}) {
  const after = useSnapshot(workId, selected);
  const before = useSnapshot(workId, previous);
  const actions = <>
    <Button size="xs" variant="default" disabled={after.data?.text == null} onClick={onContent}>この版の本文を見る</Button>
    <Button size="xs" variant="default" onClick={onOriginal}>この版の保存データを見る</Button>
  </>;
  if (single) return <EmptyState
    icon={Icons.versionHistory}
    title="まだ改稿はありません"
    description={`改稿を保存すると、ここで前の版と比べられます。${single.lastCheckedAt ? `最後の確認は${formatFreshness(single.lastCheckedAt)}です。` : ""}`}
    action={<div className="history-layout__empty-actions">
      {actions}
      <Button size="xs" variant="default" leftSection={<Icons.checkNow size={IconSize.menu} />} disabled={single.readOnly} loading={single.checking} onClick={single.onCheck}>改稿を確認</Button>
    </div>}
  />;
  if (after.isLoading || before.isLoading) return <LoadingState label="変更内容を読み込んでいます" />;
  if (after.error || before.error) return <ErrorState error={after.error ?? before.error} retry={() => { void after.refetch(); if (previous) void before.refetch(); }} />;
  if (after.data?.text === null || (previous && before.data?.text === null)) return <Stack gap="md">
    <div className="revision-diff__header"><Text fw={700}>第{selected.version}版</Text><div className="revision-diff__actions">{actions}</div></div>
    <Alert color="gray">一方の版に本文が保存されていないため、本文の差分は比較できません。</Alert>
    {before.data?.metadata && after.data?.metadata && <RevisionMetadataDiff before={before.data.metadata} after={after.data.metadata} />}
  </Stack>;
  return <RevisionDiff
    beforeVersion={previous?.version ?? null}
    afterVersion={selected.version}
    beforeText={previous ? before.data?.text ?? null : null}
    afterText={after.data?.text ?? ""}
    beforeMetadata={previous ? before.data?.metadata : undefined}
    afterMetadata={after.data?.metadata}
    actions={actions}
  />;
}

const EDIT_LABEL: Record<EditRole, string> = { active: "編集版", draft: "下書き", archived: "以前の編集版" };
const EDIT_NOTE: Record<EditRole, string> = {
  active: "読書画面とEPUBに使われています",
  draft: "反映するまで、読書画面とEPUBには使われません",
  archived: "いまは使われていません",
};

/** 編集版と、その基準にした版。 */
function EditChanges({ workId, revision, role, actions }: { workId: string; revision: ShelfEditorRevision; role: EditRole; actions: ReactNode }) {
  const compared = useQuery({ queryKey: ["shelf-compare-edit", workId, revision.id], queryFn: () => shelfCompareEdit(workId, revision.id) });
  if (compared.isLoading) return <LoadingState label="変更内容を読み込んでいます" />;
  if (compared.error || !compared.data) return <ErrorState error={compared.error} retry={() => compared.refetch()} />;
  const { before, after } = compared.data;
  return <RevisionDiff
    beforeVersion={before === null ? null : revision.baseVersion}
    afterVersion={revision.baseVersion}
    beforeLabel={before === null ? undefined : `第${revision.baseVersion}版`}
    afterLabel={EDIT_LABEL[role]}
    beforeText={before}
    afterText={after}
    note={`${EDIT_NOTE[role]}${revision.title ? `・題は「${revision.title}」` : ""}`}
    actions={actions}
  />;
}
