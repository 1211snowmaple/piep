import { useEffect, useMemo, type ReactNode } from "react";
import { ActionIcon, Anchor, Button, Loader, Progress, Text, Tooltip } from "@mantine/core";
import { useForm, isNotEmpty } from "@mantine/form";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useQuery } from "@tanstack/react-query";
import { AppLink, useAppNavigate } from "@/app/router";
import { useWorkspace, type EpubQueueId } from "@/app/WorkspaceContext";
import { EmptyState, ErrorState, LoadingState } from "@/components/AsyncState";
import { ClippedTooltip } from "@/components/ClippedTooltip";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { PageHeader } from "@/components/PageHeader";
import { PageStatus } from "@/components/PageStatus";
import { WorkCover } from "@/components/WorkCover";
import { requestOperationCancel, useOperationJobs } from "@/features/jobs/operationJobs";
import { shelfEntriesByIds } from "@/features/library/shelf";
import { errorMessage, formatBytes, formatNumber, dayTime } from "@/lib/format";
import { Icons, IconSize } from "@/lib/icons";
import { ProviderMark } from "@shared/ui/ProviderMark";
import { chooseEpubOutputDirectory, listEpubTemplates } from "@/services/epubApi";
import { getIpc } from "@/services/ipc";
import { openFilesystemPath } from "@/services/openerApi";
import type { ShelfEntry } from "@/types/library";
import { BookSample } from "./BookSample";
import { dismissEpubRun, readLastExport, startEpubExport, useEpubRun, type ExportRun, type ExportRowState } from "./epubRun";
import { AUTO_TEMPLATE, readExportSettings, writeExportSettings, type EpubExportSettings } from "./exportSettings";
import { ExportSettingsForm } from "./ExportSettingsForm";

/**
 * キューの作品を棚の ID でまとめて引く（並びはキューの順）。一件ずつ引くと、数百冊のキューで
 * 開くたびにその数だけ往復していた。
 */
async function queuedWorks(queue: EpubQueueId[]): Promise<ShelfEntry[]> {
  // 書き出す順は積んだ順。
  const order = new Map(queue.map((id, index) => [id, index]));
  return (await shelfEntriesByIds(queue)).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

interface QueueRow {
  work: ShelfEntry;
  state: ExportRowState | null;
  /** まだキューにある作品。 */
  queued: boolean;
}

/** 書き出しの前・途中・後を、同じ行のまま一つの一覧にする。 */
function queueRows(works: ShelfEntry[], queue: Set<EpubQueueId>, run: ExportRun | null): QueueRow[] {
  const running = Boolean(run && !run.finishedAt);
  const listed = new Set<string>();
  const rows: QueueRow[] = [];
  for (const work of run?.works ?? []) {
    const state = run?.states[work.id] ?? null;
    const queued = queue.has(work.id);
    // 書けなかった作品をキューから外したら、行も消える。
    if (!running && !queued && state !== "published") continue;
    // 書き出した後にもう一度入れた作品は、これから書き出す物として並べる。
    rows.push({ work: works.find((item) => item.id === work.id) ?? work, state: !running && queued && state === "published" ? null : state, queued });
    listed.add(work.id);
  }
  for (const work of works) if (!listed.has(work.id)) rows.push({ work, state: null, queued: true });
  return rows;
}

/** 外した行のボタンは消える。続けて外せるよう、次の行（無ければ前の行）へ焦点を移す。 */
function focusNextRow(button: HTMLElement) {
  const row = button.closest("li");
  const next = row?.nextElementSibling ?? row?.previousElementSibling;
  Array.from(next?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []).pop()?.focus();
}

export default function EpubPage() {
  const navigate = useAppNavigate();
  const nativeActions = !getIpc().isPreview;
  const { epubQueue, removeFromEpubQueue, clearEpubQueue } = useWorkspace();
  const run = useEpubRun();
  const running = Boolean(run && !run.finishedAt);
  const job = useOperationJobs().find((item) => item.id === run?.jobId);
  // 前に書き出したときの決めごとから始める。開くたびに初期値へ戻り、出力先
  // フォルダーまで毎回選び直しだった。
  const form = useForm<EpubExportSettings>({ initialValues: readExportSettings(), validate: { templateName: isNotEmpty("テンプレートを選択してください"), outputDir: isNotEmpty("保存先のフォルダーを選んでください") }, validateInputOnBlur: ["templateName"] });
  // 作品ごとに問い合わせると、数百冊のキューを開くたびに
  // 同じ数だけ IPC を往復するため、一度に取得する。
  const queueQuery = useQuery({
    queryKey: ["epub-queue-works", epubQueue],
    queryFn: () => queuedWorks(epubQueue),
    enabled: epubQueue.length > 0,
    // 一冊外すたびに、残りの一覧まで読み込み中に戻さない。
    placeholderData: (previous) => previous,
  });
  const queued = useMemo(() => new Set(epubQueue), [epubQueue]);
  const works = useMemo(() => (queueQuery.data ?? []).filter((work) => queued.has(work.id)), [queueQuery.data, queued]);
  const templates = useQuery({ queryKey: ["epub-templates"], queryFn: listEpubTemplates });
  // 憶えていたテンプレートが改名・削除されていたら「自動」へ戻す。選択欄は空に
  // 見えるのに古い名前で書き出し、失敗していた。
  const templateName = form.values.templateName;
  const setExportField = form.setFieldValue;
  useEffect(() => {
    if (!templates.data || templateName === AUTO_TEMPLATE) return;
    if (!templates.data.some((item) => item.name === templateName)) setExportField("templateName", AUTO_TEMPLATE);
  }, [setExportField, templateName, templates.data]);
  // キューに入れた後で棚から外した作品は一覧に戻らないので、
  // 空の行を表示せずキューからも外す。
  const settled = queueQuery.isSuccess && !queueQuery.isPlaceholderData;
  useEffect(() => {
    if (!settled || !epubQueue.length) return;
    const found = new Set(works.map((work) => work.id));
    const staleIds = epubQueue.filter((id) => !found.has(id));
    if (staleIds.length) removeFromEpubQueue(staleIds);
  }, [epubQueue, removeFromEpubQueue, settled, works]);

  const rows = useMemo(() => queueRows(works, queued, run), [queued, run, works]);
  const written = rows.filter((row) => row.state === "published" && !running);
  const totalSize = works.reduce((sum, work) => sum + work.fileSizeBytes, 0);
  const sizeOf = (row: QueueRow) => run?.books[row.work.id]?.fileSizeBytes ?? 0;

  const selectOutput = async () => {
    try {
      const path = await chooseEpubOutputDirectory();
      if (!path) return;
      form.setFieldValue("outputDir", path);
      form.clearFieldError("outputDir");
      // 選んだ先はその場で憶える。書き出す前に画面を離れても、次は選び直さずに済む。
      writeExportSettings({ ...form.getValues(), outputDir: path });
    } catch (error) {
      notifications.show({ color: "red", title: "保存先を選択できません", message: errorMessage(error) });
    }
  };
  const openPath = async (path: string, title: string) => {
    try {
      await openFilesystemPath(path);
    } catch (error) {
      notifications.show({ color: "red", title, message: errorMessage(error) });
    }
  };
  const submit = form.onSubmit((values) => {
    writeExportSettings(values);
    void startEpubExport({ ...values, works }, removeFromEpubQueue);
  });

  const list = !rows.length && !epubQueue.length ? (
    <EmptyState icon={Icons.epub} title="EPUBキューに作品がありません" description="ライブラリや作品の画面で「EPUBキューに追加」を押すと、ここに並びます。" action={<Button variant="default" onClick={() => navigate("/library")}>ライブラリを開く</Button>} />
  ) : (
    <section className="epub-section" aria-label={epubQueue.length ? "書き出す作品" : "書き出した本"}>
      <div className="epub-section__head">
        <h2>{epubQueue.length ? "書き出す作品" : "書き出した本"}</h2>
        <Text size="sm" c="dimmed" className="epub-section__sub">
          {!epubQueue.length
            ? `${formatNumber(written.length)}冊・${formatBytes(written.reduce((sum, row) => sum + sizeOf(row), 0))}`
            : written.length
              ? `残り${formatNumber(works.length)}作品・書き出し済み ${formatNumber(written.length)}冊`
              : `${formatNumber(works.length)}作品・元データ ${formatBytes(totalSize)}`}
        </Text>
        {epubQueue.length
          ? <DangerButton size="xs" disabled={running} onClick={() => modals.openConfirmModal({ title: `${formatNumber(epubQueue.length)}作品をEPUBキューから外しますか？`, children: <Text size="sm">作品と、書き出したファイルはそのままです。</Text>, confirmProps: DANGER_CONFIRM, labels: { confirm: `${formatNumber(epubQueue.length)}作品を外す`, cancel: "キャンセル" }, onConfirm: clearEpubQueue })}>すべて外す</DangerButton>
          : <Button size="xs" variant="default" onClick={dismissEpubRun}>一覧を消去</Button>}
      </div>
      {queueQuery.isLoading && !rows.length ? <LoadingState label="作品情報を読み込んでいます" />
        : queueQuery.error && !rows.length ? <ErrorState error={queueQuery.error} retry={() => queueQuery.refetch()} />
          : (
            <ol className="epub-list">
              {rows.map((row, index) => {
                const book = run?.books[row.work.id];
                return (
                  <li key={row.work.id} className="epub-row">
                    <span className="epub-row__index">{index + 1}</span>
                    <WorkCover work={row.work} variant="compact" className="epub-row__cover" />
                    <div className="epub-row__copy">
                      <ClippedTooltip label={row.work.title}><AppLink to={`/works/${row.work.id}`} className="epub-row__title">{row.work.title}</AppLink></ClippedTooltip>
                      <span className="epub-row__author"><span>{row.work.personName || row.work.authorName}</span><ProviderMark provider={row.work.source} compact /></span>
                    </div>
                    <RowState state={row.state} issues={book?.issues.length ?? 0} reason={book?.error ?? null} />
                    <span className="epub-row__fact">{row.state === "published" && book ? formatBytes(book.fileSizeBytes ?? 0) : `${formatNumber(row.work.textLength)}字`}</span>
                    {row.state === "published" && !running
                      ? <Tooltip label="EPUBを開く"><ActionIcon variant="subtle" color="gray" size="lg" aria-label={`${row.work.title}のEPUBを開く`} disabled={!nativeActions || !book?.path} onClick={() => { if (book?.path) void openPath(book.path, "EPUBを開けません"); }}><Icons.read size={IconSize.action} /></ActionIcon></Tooltip>
                      : <Tooltip label="キューから外す"><ActionIcon variant="subtle" color="gray" size="lg" aria-label={`${row.work.title}をキューから外す`} disabled={running && row.state !== null} onClick={(event) => { focusNextRow(event.currentTarget); removeFromEpubQueue(row.work.id); }}><Icons.cancel size={IconSize.action} /></ActionIcon></Tooltip>}
                  </li>
                );
              })}
            </ol>
          )}
    </section>
  );

  return (
    <div className="page page--contained epub-page">
      <PageHeader
        title="EPUBキュー"
        actions={<Button variant="default" leftSection={<Icons.epubTemplate size={IconSize.menu} />} onClick={() => navigate("/epub/templates")}>テンプレートスタジオ</Button>}
      />
      <ExportStatus run={run} nativeActions={nativeActions} onSelectOutput={selectOutput} onOpen={(path) => { void openPath(path, "出力先を開けません"); }} />
      <div className="epub-layout">
        <div className="epub-layout__main">
          {list}
          {rows.length > 0 && <BookSample works={rows.map((row) => row.work)} templateName={templateName} writingMode={form.values.writingMode} />}
        </div>
        <form className="epub-layout__side" onSubmit={submit}>
          <h2>書き出しの設定</h2>
          {/* 書き出している間も形は変えず、薄くして押せなくする。 */}
          <fieldset className="epub-fieldset" disabled={running} data-dim={running || undefined} inert={running}>
            <ExportSettingsForm form={form} templates={templates.data ?? []} templatesLoading={templates.isLoading} templatesFailed={Boolean(templates.error)} onSelectOutput={() => { void selectOutput(); }} />
          </fieldset>
          {running
            ? <DangerButton type="button" size="md" fullWidth disabled={!job?.canCancel} onClick={() => { if (run) void requestOperationCancel(run.jobId); }}>{job?.status === "canceling" ? "中止しています" : "中止"}</DangerButton>
            : <Button type="submit" size="md" fullWidth disabled={!works.length || queueQuery.isPlaceholderData}>{works.length ? `${formatNumber(works.length)}冊を書き出す` : "書き出す"}</Button>}
          <Text size="xs" c="dimmed">編集版がある作品は、編集版で書き出します。反映していない下書きは使いません。</Text>
          {run?.finishedAt && <ExportFindings run={run} onEditTemplate={() => navigate("/epub/templates")} />}
        </form>
      </div>
    </div>
  );
}

/** 一冊ずつの印。書き出す前には何も出さない。 */
function RowState({ state, issues, reason }: { state: ExportRowState | null; issues: number; reason: string | null }) {
  if (!state) return <span />;
  const [label, tone] = state === "waiting" ? ["待機中", undefined]
    : state === "running" ? ["書き出し中", "info"]
      : state === "failed" ? ["未完了", "bad"]
        : state === "invalid" ? ["検査で不合格", "bad"]
          : issues ? [`確認 ${issues}件`, "warn"] : ["完了", undefined];
  const mark = <span className="epub-row__state" data-tone={tone}>{label}</span>;
  return reason ? <Tooltip label={reason} multiline maw={360}>{mark}</Tooltip> : mark;
}

/** 題の下の一行。書き出しの前・途中・後のどれでも、同じ場所に同じ高さで置く。 */
function ExportStatus({ run, nativeActions, onSelectOutput, onOpen }: { run: ExportRun | null; nativeActions: boolean; onSelectOutput: () => void; onOpen: (path: string) => void }) {
  // 終わった書き出しの控えを読み直すため、run が変わるたびに見る。
  const last = useMemo(() => (run && !run.finishedAt ? null : readLastExport()), [run]);
  const books = run ? Object.values(run.books) : [];
  const published = books.filter((book) => book.status === "published");
  const broken = books.filter((book) => book.status !== "published");
  const flagged = published.filter((book) => book.issues.length > 0).length;
  const place = run?.finishedAt ? `${dayTime(run.finishedAt)}・${run.outputDir}` : "";
  let icon: ReactNode = <Icons.info size={IconSize.action} />;
  let tone: "ok" | "warn" | "bad" | undefined;
  let title = "まだ書き出していません";
  let sub = "";
  let openable = last?.outputDir ?? null;
  if (run && !run.finishedAt) {
    const states = Object.values(run.states);
    const done = states.filter((state) => state !== "waiting" && state !== "running").length;
    icon = <Loader size={16} aria-hidden />;
    title = `${Math.min(done + 1, states.length)} / ${states.length}冊を書き出し中`;
    sub = run.current;
    openable = run.outputDir;
  } else if (run?.error) {
    [icon, tone, title, sub] = [<Icons.error key="bad" size={IconSize.action} />, "bad", "EPUBを書き出せませんでした", run.error];
  } else if (run?.canceled) {
    title = "書き出しを中止しました";
    sub = `残りの${run.works.length - published.length}作品はキューにあります`;
    openable = published.length ? run.outputDir : null;
  } else if (run && broken.length) {
    [icon, tone, title, sub] = [<Icons.error key="bad" size={IconSize.action} />, "bad", `${broken.length}冊を書き出せませんでした`, broken.length === 1 ? broken[0].error ?? "検査に通りませんでした" : ""];
    openable = published.length ? run.outputDir : null;
  } else if (run && flagged) {
    [icon, tone, title, sub] = [<Icons.warning key="warn" size={IconSize.action} />, "warn", `${published.length}冊のうち${flagged}冊に確認する点があります`, place];
    openable = run.outputDir;
  } else if (run) {
    [icon, tone, title, sub] = [<Icons.confirm key="ok" size={IconSize.action} />, "ok", `${published.length}冊を書き出しました`, place];
    openable = run.outputDir;
  } else if (last) {
    title = "前回の書き出し";
    sub = `${dayTime(last.at)}・${last.count}冊`;
  }
  const total = run ? run.works.length : 0;
  const finished = run ? Object.values(run.states).filter((state) => state !== "waiting" && state !== "running").length : 0;
  return (
    <PageStatus
      tone={tone}
      icon={icon}
      title={title}
      sub={sub}
      links={<>
        {run?.finishedAt && (run.error || broken.some((book) => book.status === "failed")) && <Anchor component="button" type="button" size="sm" fw={600} onClick={onSelectOutput}>保存先を変更</Anchor>}
        {openable && nativeActions && <Anchor component="button" type="button" size="sm" onClick={() => onOpen(openable)}>フォルダーを開く</Anchor>}
      </>}
    >
      {run && !run.finishedAt && <Progress className="page-status__bar" size="sm" value={total ? finished / total * 100 : 0} aria-label={`EPUBの書き出し ${finished}/${total}`} />}
    </PageStatus>
  );
}

/** 元の画像そのものについての指摘。 */
const IMAGE_ISSUES = new Set(["KINDLE-COVER-SMALL", "EPUB-IMAGES-SKIPPED"]);

/**
 * 書けなかった理由と、書き出した後の検査で見つかった点。
 *
 * 読書アプリや転送先が理由を出さず本を拒むことがあるため、書き出した本は一冊ずつ
 * 開き直して検査している。
 */
function ExportFindings({ run, onEditTemplate }: { run: ExportRun; onEditTemplate: () => void }) {
  const found = run.works.flatMap((work) => {
    const book = run.books[work.id];
    return book && (book.error || book.issues.length) ? [{ work, book }] : [];
  });
  if (!found.length) return null;
  const invalid = found.some(({ book }) => book.status === "invalid");
  const issues = found.flatMap(({ book }) => book.issues);
  const checked = issues.length > 0;
  // 画像の大きさや収録できない画像は、テンプレートでは直せない。
  const templateHelps = issues.some((issue) => !IMAGE_ISSUES.has(issue.code));
  return (
    <section className="epub-findings" aria-label="書き出しの結果">
      <h2>{checked ? "検査の結果" : "書き出せなかった理由"}</h2>
      {invalid && <Text size="xs" c="dimmed">検査に通らなかった作品は、ファイルを置かずにキューへ残しました。</Text>}
      <div className="epub-findings__list" tabIndex={0} role="group" aria-label="見つかった点">
        {found.map(({ work, book }) => (
          <div key={work.id} className="epub-finding">
            <b>{work.title}</b>
            {book.error && <p>{book.error}</p>}
            {book.issues.map((issue, index) => <p key={index}>{issue.message}<small>{issue.location}</small></p>)}
          </div>
        ))}
      </div>
      {templateHelps && <Button variant="default" size="xs" onClick={onEditTemplate}>テンプレートを編集</Button>}
    </section>
  );
}
