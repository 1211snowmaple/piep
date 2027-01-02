import { MoreLink } from "@shared/ui/MoreLink";
import { formatFreshness, dayTime } from "@shared/format";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ActionIcon, Alert, Anchor, Button, Group, Loader, Menu, Modal, SegmentedControl, Skeleton, Stack, Switch, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { ScreenNotice } from "@/components/ScreenNotice";
import { SettingRow } from "@/components/SettingRow";
import { SettingsGroup } from "@/features/settings/SettingsParts";
import { Icons, IconSize } from "@/lib/icons";
import { adminApi, failureMessage, type Connection, type ConnectionChange, type ConnectionState, type TlsMode } from "../api";
import { addressProblem, adminPlace, connectionWarnings, draftConnection, sameConnection, windowLabel, type AdminPage, type ConnectionDraft } from "../format";
import { CodeLine, copyText, LoadFailed, PageHead, showFailure, useReauth, useStatus } from "../shared";
import { TimeField } from "@/components/TimeField";
import { freshVersion } from "./OverviewPage";
import { NotifyRows } from "./NotifyRows";
import { updateResult } from "./UpdateHistoryPage";

function NameRow({ unsaved }: { unsaved: RefObject<string | null> }) {
  const status = useStatus();
  const client = useQueryClient();
  const serverName = status.data?.serverName;
  const [draft, setDraft] = useState(unsaved.current);
  const name = draft ?? serverName ?? "";
  // 書きかけは、ほかのページへ移っても残す（「接続」と同じ）。
  useEffect(() => { unsaved.current = draft === serverName ? null : draft; }, [draft, serverName, unsaved]);
  const save = async () => {
    try {
      await adminApi.setServerName(name);
      notifications.show({ message: "名前を変更しました" });
      await client.invalidateQueries({ queryKey: ["status"] });
      setDraft(null);
    } catch (error) {
      showFailure(error);
    }
  };
  return (
    <SettingsGroup title="サーバーの名前">
      <SettingRow
        label="名前"
        descriptionId="server-name"
        description="携帯のアプリと、この画面の左上に表示します"
        control={(
          <form className="adm-inline-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <TextInput aria-label="サーバーの名前" aria-describedby="server-name" className="adm-field" value={name} maxLength={64} onChange={(event) => setDraft(event.currentTarget.value)} />
            <Button type="submit" variant="default" disabled={!status.data || !name.trim() || name === status.data.serverName}>保存</Button>
          </form>
        )}
      />
    </SettingsGroup>
  );
}

function UpdateRows({ go }: { go: (page: AdminPage) => void }) {
  const status = useStatus();
  const client = useQueryClient();
  const { confirmed } = useReauth();
  const [pending, setPending] = useState<string | null>(null);
  const data = status.data;
  const update = data?.update;
  const history = useQuery({ queryKey: ["update-history"], queryFn: adminApi.updateHistory, enabled: Boolean(update) });
  const updateWindow = update?.window;
  const [start, setStart] = useState("03:00");
  const [end, setEnd] = useState("06:00");
  useEffect(() => {
    const [from, to] = updateWindow?.split("-") ?? [];
    if (from && to) {
      setStart(from);
      setEnd(to);
    }
  }, [updateWindow]);
  if (!data) return <div className="setting-row"><Skeleton height={36} /></div>;
  if (!update) return <SettingRow label={data.version} description={<>このサーバーは、画面から更新できません。<span className="adm-code">piep-server install</span> で置くと、自動で更新できるようになります</>} />;
  const perform = async (name: string, action: () => Promise<unknown>, done?: string) => {
    setPending(name);
    try {
      await action();
      if (done) notifications.show({ message: done });
      await client.invalidateQueries({ queryKey: ["status"] });
    } catch (error) {
      showFailure(error);
    } finally {
      setPending(null);
    }
  };
  const fresh = freshVersion(data);
  const applying = update.phase.state === "applying";
  const checked = update.lastCheckedAt ? `・${formatFreshness(update.lastCheckedAt)}に確認` : "・まだ確認していません";
  const saveSettings = (auto: boolean, window: string) => void perform("settings", () => adminApi.setUpdateSettings(auto, window));
  const commitWindow = () => {
    if (!start || !end) {
      const [from, to] = update.window.split("-");
      if (!start) setStart(from);
      if (!end) setEnd(to);
      return;
    }
    const next = `${start}-${end}`;
    if (start !== end && next !== update.window) saveSettings(update.auto, next);
  };
  const rollback = () => modals.openConfirmModal({
    title: `${update.previous}に戻しますか？`,
    children: <Text size="sm">更新した後に受け取ったライブラリ、端末の登録、パスワードの変更は、更新する前の状態に戻ります。ライブラリは、デスクトップ版から同期し直せます。戻したバージョンには、自動では更新しません。</Text>,
    labels: { confirm: "前のバージョンに戻す", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => {
      void confirmed(() => adminApi.rollback()).then(() => client.invalidateQueries({ queryKey: ["status"] })).catch(showFailure);
    },
  });
  const latest = history.data?.[0];
  return (
    <>
      <SettingRow
        label={applying ? "更新しています" : fresh ? `${fresh}に更新できます` : "最新のバージョンです"}
        description={<>
          今は{data.version}{checked}{fresh && update.auto && `・${windowLabel(update.window)}に自動で更新します`}
          {update.lastError && <span className="settings-error adm-line">{update.lastError}</span>}
        </>}
        control={<>
          {fresh
            ? <Button loading={pending === "apply"} disabled={applying} onClick={() => void perform("apply", adminApi.applyUpdate, "更新を始めました。サーバーは数十秒ほど止まります。")}>今すぐ更新</Button>
            : <Button variant="default" loading={pending === "check" || update.phase.state === "checking"} disabled={applying} onClick={() => void perform("check", adminApi.checkUpdate)}>更新を確認</Button>}
          <Menu position="bottom-end" width={220}>
            <Menu.Target><ActionIcon size={36} variant="default" aria-label="更新のほかの操作"><Icons.more size={IconSize.menu} /></ActionIcon></Menu.Target>
            <Menu.Dropdown>
              {fresh && <Menu.Item onClick={() => void perform("check", adminApi.checkUpdate)}>更新を確認</Menu.Item>}
              <Menu.Item color="red" disabled={!update.previous || applying} onClick={rollback}>前のバージョンに戻す</Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </>}
      />
      {update.skipped.length > 0 && (
        <SettingRow
          label={`${update.skipped.join("、")}には更新しません`}
          description="起動できなかったか、前のバージョンに戻したため、飛ばしています"
          control={<Button variant="default" loading={pending === "retry"} onClick={() => void perform("retry", adminApi.retrySkipped, "もう一度更新します。")}>再試行</Button>}
        />
      )}
      <SettingRow
        label="自動で更新する"
        descriptionId="auto-update"
        description="オフにしても、新しいバージョンの確認は続けます"
        control={<Switch aria-label="自動で更新する" aria-describedby="auto-update" checked={update.auto} disabled={pending !== null} onChange={(event) => saveSettings(event.currentTarget.checked, update.window)} />}
      />
      <SettingRow
        label="更新する時間帯"
        description={start !== "" && start === end ? <span className="settings-error" role="alert">開始と終了を別の時刻にすると、保存します</span> : undefined}
        control={<>
          <TimeField hideLabel label="更新する時間帯の開始" disabled={!update.auto} value={start} onChange={setStart} onCommit={commitWindow} />
          <span aria-hidden>〜</span>
          <TimeField hideLabel label="更新する時間帯の終了" disabled={!update.auto} value={end} onChange={setEnd} onCommit={commitWindow} />
        </>}
      />
      <SettingRow
        label="更新の履歴"
        description={history.isPending ? "確認しています" : history.isError && !history.data ? `履歴を読み込めませんでした。${failureMessage(history.error)}` : latest ? `${dayTime(latest.at)}・${latest.to}・${updateResult(latest)}` : "まだ更新していません"}
        control={history.isError && !history.data ? <Button variant="default" loading={history.isFetching} onClick={() => void history.refetch()}>再試行</Button> : <MoreLink aria-label="更新の履歴をすべて表示" disabled={!latest} onClick={() => go("update-history")}>すべて表示</MoreLink>}
      />
    </>
  );
}

const TLS_CHOICES: Array<{ value: TlsMode; label: string; description: string }> = [
  { value: "none", label: "使わない", description: "サーバーのPCの中だけで使うときや、公開URLの側でHTTPSを受けているときに選びます" },
  { value: "self-signed", label: "自動で作成", description: "公開の証明書を使わず、直接接続するときに選びます。携帯は、登録するときに証明書を覚えます" },
  { value: "files", label: "ファイルを指定", description: "持っている証明書と鍵を使うときに選びます" },
];

/** `expected` は変えた接続の設定。設定を変えずに再起動しただけなら無い。 */
export interface Restart { startedAt: string | null; expected: Connection | null; moveTo: string | null }

/** 再起動を待つ。ほかのページへ移っても消えないよう、ページの外に置く。始まった時刻が変われば立ち上がり直している。 */
export function RestartDialog({ restart, onDone }: { restart: Restart | null; onDone: () => void }) {
  const client = useQueryClient();
  const [state, setState] = useState<"waiting" | "back" | "rolledBack" | "slow">("waiting");
  useEffect(() => {
    if (!restart || restart.moveTo) return;
    setState("waiting");
    let stopped = false;
    const begun = Date.now();
    const poll = async () => {
      while (!stopped) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        if (stopped) return;
        try {
          const status = await adminApi.status();
          if (status.startedAt === restart.startedAt) continue;
          const connection = await adminApi.connection();
          client.setQueryData(["connection"], connection);
          await client.invalidateQueries();
          setState(!restart.expected || sameConnection(connection.running, restart.expected) ? "back" : "rolledBack");
          return;
        } catch {
          // 止まっている間は届かない。
        }
        if (Date.now() - begun > 60_000) setState("slow");
      }
    };
    void poll();
    return () => { stopped = true; };
  }, [client, restart]);
  const waiting = state === "waiting" || state === "slow";
  return (
    <Modal opened={restart !== null} onClose={onDone} withCloseButton={!waiting || Boolean(restart?.moveTo)} closeOnClickOutside={false} closeOnEscape={!waiting} title="サーバーの再起動" centered>
      {restart?.moveTo ? (
        <Stack gap="md">
          <Text>管理画面のアドレスが変わりました。サーバーが起動したら、新しいアドレスを開いてログインしてください。</Text>
          {restart.moveTo.includes("サーバーのPCのアドレス")
            ? <Text className="adm-code adm-move-link">{restart.moveTo}</Text>
            : <Anchor href={restart.moveTo} className="adm-code adm-move-link">{restart.moveTo}</Anchor>}
          {restart.moveTo.startsWith("http://127.0.0.1") && <Text c="dimmed" size="sm">このアドレスは、サーバーのPCのブラウザでだけ開けます。</Text>}
        </Stack>
      ) : waiting ? (
        <Stack gap="md" align="flex-start">
          <Group gap="sm"><Loader size="sm" /><Text>サーバーを再起動しています。数秒から数十秒かかります。</Text></Group>
          {state === "slow" && <Text c="dimmed" size="sm">時間がかかっています。{restart?.expected ? "新しい設定で起動できないときは、前の設定に戻して起動します。サーバーのPCも確認してください。" : "サーバーのPCも確認してください。"}</Text>}
        </Stack>
      ) : state === "back" ? (
        <Stack gap="md">
          <Text>{restart?.expected ? "新しい設定で起動しました。" : "再起動しました。"}</Text>
          <Group justify="flex-end"><Button onClick={onDone}>閉じる</Button></Group>
        </Stack>
      ) : (
        <Stack gap="md">
          <Text>新しい設定では起動できなかったため、前の設定に戻しました。理由は「記録」で確認できます。</Text>
          <Group justify="flex-end"><Button onClick={onDone}>閉じる</Button></Group>
        </Stack>
      )}
    </Modal>
  );
}

function ConnectionForm({ state, unsaved, onRestart }: { state: ConnectionState; unsaved: RefObject<ConnectionDraft | null>; onRestart: (restart: Restart) => void }) {
  const client = useQueryClient();
  const status = useStatus();
  const { confirmed } = useReauth();
  const base = state.saved ?? state.running;
  const [draft, setDraft] = useState<ConnectionDraft>(() => unsaved.current ?? draftConnection(base));
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const shown = useRef(base);
  useEffect(() => {
    if (shown.current === base) return;
    shown.current = base;
    setDraft(draftConnection(base));
  }, [base]);
  const set = (patch: Partial<ConnectionDraft>) => {
    setProblem(null);
    setDraft((current) => ({ ...current, ...patch }));
  };
  const adminListen = draft.adminListen ?? state.localAdminAddress;
  const next = useMemo(() => toConnection(draft, state.localAdminAddress), [draft, state.localAdminAddress]);
  const place = adminPlace(next);
  // 名前で開いていることもあるので、ブラウザのアドレスではなく今の設定の場所と比べる。
  const runningPlace = adminPlace(state.running)?.url ?? null;
  const movedTo = (connection: Connection) => {
    const target = adminPlace(connection)?.url ?? null;
    return target !== runningPlace ? target : null;
  };
  const moves = (place?.url ?? null) !== runningPlace;
  const dirty = !sameDraft(draft, draftConnection(base)) || draft.cert.trim() !== "" || draft.key.trim() !== "";
  // ほかの項目を見に行って戻っても、書きかけが残るようにする。
  useEffect(() => { unsaved.current = dirty ? draft : null; }, [dirty, draft, unsaved]);
  const waitingRestart = state.saved !== null && !sameConnection(state.saved, state.running);

  const change = (): ConnectionChange => ({
    listen: draft.listen.trim(),
    adminListen: draft.split ? adminListen.trim() : null,
    publicUrl: draft.publicUrl.trim(),
    tls: draft.tls,
    cert: draft.tls === "files" ? draft.cert.trim() || null : null,
    key: draft.tls === "files" ? draft.key.trim() || null : null,
  });

  const restartNow = async (expected: Connection, moveTo: string | null) => {
    const startedAt = status.data?.startedAt ?? null;
    const done = await confirmed(async () => { await adminApi.restart(); return true; });
    if (done) onRestart({ startedAt, expected, moveTo });
  };

  const save = async (andRestart: boolean) => {
    setPending(true);
    setProblem(null);
    try {
      const saved = await confirmed(() => adminApi.saveConnection(change()));
      if (!saved) return;
      client.setQueryData(["connection"], saved);
      if (andRestart && saved.saved) {
        await restartNow(saved.saved, movedTo(saved.saved));
      } else {
        notifications.show({ message: "保存しました。サーバーを再起動すると切り替わります。" });
      }
    } catch (error) {
      setProblem(failureMessage(error));
    } finally {
      setPending(false);
    }
  };

  const askSave = () => {
    const wrong = addressProblem(next);
    if (wrong) {
      setProblem(wrong);
      return;
    }
    if (!state.restartable && !moves) {
      void save(false);
      return;
    }
    modals.openConfirmModal({
      title: state.restartable ? "保存して再起動しますか？" : "保存しますか？",
      children: (
        <Stack gap="xs">
          {state.restartable && <Text size="sm">数秒間、携帯から接続できません。新しい設定で起動できないときは、前の設定に戻します。</Text>}
          {moves && <Text size="sm">{state.restartable ? "" : "サーバーを再起動すると、"}{place ? <>管理画面は <span className="adm-code">{place.url}</span> に移ります。</> : "管理画面は使えなくなります。"}このページは開けなくなります。</Text>}
        </Stack>
      ),
      labels: { confirm: state.restartable ? "保存して再起動" : "保存", cancel: "キャンセル" },
      onConfirm: () => void save(state.restartable),
    });
  };

  return (
    <>
      {waitingRestart && (
        <ScreenNotice
          tone="warning"
          title="保存した設定は、まだ使われていません"
          actions={state.restartable && state.saved && (
            <Button size="xs" variant="default" onClick={() => {
              const saved = state.saved as Connection;
              modals.openConfirmModal({
                title: "再起動しますか？",
                children: <Text size="sm">数秒間、携帯から接続できません。新しい設定で起動できないときは、前の設定に戻します。</Text>,
                labels: { confirm: "再起動", cancel: "キャンセル" },
                onConfirm: () => void restartNow(saved, movedTo(saved)).catch(showFailure),
              });
            }}>再起動</Button>
          )}
        >サーバーを再起動すると切り替わります</ScreenNotice>
      )}
      <form ref={form} tabIndex={-1} className="setting-rows adm-form" onSubmit={(event) => { event.preventDefault(); if (dirty) askSave(); }}>
        <SettingRow
          label="携帯用のアドレス"
          descriptionId="listen"
          description="携帯のアプリが接続するアドレスです。ほかの機器から使うときは 0.0.0.0:38777 にして、証明書を選びます"
          control={<TextInput className="adm-field" aria-label="携帯用のアドレス" aria-describedby="listen" placeholder="127.0.0.1:38777" value={draft.listen} onChange={(event) => set({ listen: event.currentTarget.value })} />}
        />
        <SettingRow
          label="公開URL"
          descriptionId="public-url"
          description="https で始まるアドレスです。登録に優先して使います。空のときは、接続に使ったアドレスを使います"
          control={<TextInput className="adm-field" aria-label="公開URL" aria-describedby="public-url" placeholder="https://example.com/piep/" value={draft.publicUrl} onChange={(event) => set({ publicUrl: event.currentTarget.value })} />}
        />
        <SettingRow
          label="管理画面のアドレスを分ける"
          descriptionId="split"
          description={`携帯用のアドレスをインターネットに公開するときは、分けてください。分けずに公開URLを使うと、管理画面はサーバーのPCのブラウザでだけ開けます（${state.localAdminAddress}）`}
          control={<Switch aria-label="管理画面のアドレスを分ける" aria-describedby="split" checked={draft.split} onChange={(event) => set({ split: event.currentTarget.checked })} />}
        />
        {draft.split && (
          <SettingRow
            label="管理画面用のアドレス"
            control={<TextInput className="adm-field" aria-label="管理画面用のアドレス" placeholder={state.localAdminAddress} value={adminListen} onChange={(event) => set({ adminListen: event.currentTarget.value })} />}
          />
        )}
        <SettingRow
          label="証明書（HTTPS）"
          descriptionId="tls"
          description={TLS_CHOICES.find((choice) => choice.value === draft.tls)?.description}
          control={<SegmentedControl aria-label="証明書（HTTPS）" aria-describedby="tls" value={draft.tls} onChange={(value) => set({ tls: value as TlsMode })} data={TLS_CHOICES.map(({ value, label }) => ({ value, label }))} />}
        />
        {draft.tls === "files" && (
          <>
            <SettingRow label="証明書のファイル" control={<TextInput className="adm-field" aria-label="証明書のファイル" placeholder={base.tls === "files" ? "今のファイルのまま" : "C:\\piep\\cert.pem"} value={draft.cert} onChange={(event) => set({ cert: event.currentTarget.value })} />} />
            <SettingRow label="鍵のファイル" control={<TextInput className="adm-field" aria-label="鍵のファイル" placeholder={base.tls === "files" ? "今のファイルのまま" : "C:\\piep\\key.pem"} value={draft.key} onChange={(event) => set({ key: event.currentTarget.value })} />} />
          </>
        )}
        <SettingRow
          label={moves && dirty ? "再起動した後の管理画面" : "管理画面の場所"}
          description={place ? <><span className="adm-code">{place.url}</span>{place.thisMachineOnly && <span className="adm-line">サーバーのPCのブラウザでだけ開けます</span>}</> : "表示しません"}
          control={place && !place.placeholder && <ActionIcon size={36} variant="default" aria-label="管理画面の場所をコピー" onClick={() => void copyText(place.url)}><Icons.copy size={IconSize.menu} /></ActionIcon>}
        />
        <div className="adm-form-foot">
          <span role="status" data-tone={problem ? "bad" : undefined}>
            {problem ?? (dirty ? "保存していない変更があります" : state.restartable ? "変更はありません" : "この画面からは再起動できません。保存した後、サーバーのPCで再起動してください")}
          </span>
          <Button variant="default" disabled={!dirty || pending} onClick={() => { setDraft(draftConnection(base)); setProblem(null); form.current?.focus({ preventScroll: true }); }}>変更を破棄</Button>
          <Button type="submit" loading={pending} disabled={!dirty}>{state.restartable ? "保存して再起動" : "保存"}</Button>
        </div>
      </form>
    </>
  );
}

/** 書きかけの設定。管理画面の場所の決め方はサーバーの `local_admin` と同じ。 */
function toConnection(draft: ConnectionDraft, localAdminAddress: string): Connection {
  const adminListen = draft.split ? (draft.adminListen ?? localAdminAddress).trim() || null : null;
  const publicUrl = draft.publicUrl.trim() || null;
  const listen = draft.listen.trim();
  const port = (address: string) => address.slice(address.lastIndexOf(":") + 1);
  const localAdmin = !adminListen && publicUrl && port(listen) !== port(localAdminAddress) ? localAdminAddress : null;
  return { listen, adminListen, publicUrl, localAdmin, tls: draft.tls };
}

function sameDraft(a: ConnectionDraft, b: ConnectionDraft): boolean {
  return a.listen.trim() === b.listen.trim()
    && a.split === b.split
    && (!a.split || a.adminListen?.trim() === b.adminListen?.trim())
    && a.publicUrl.trim() === b.publicUrl.trim()
    && a.tls === b.tls;
}

export function SettingsPage({ go, onDisabled, unsaved, unsavedName, onRestart }: { go: (page: AdminPage) => void; onDisabled: () => void; unsaved: RefObject<ConnectionDraft | null>; unsavedName: RefObject<string | null>; onRestart: (restart: Restart) => void }) {
  const status = useStatus();
  const { confirmed } = useReauth();
  const connection = useQuery({ queryKey: ["connection"], queryFn: adminApi.connection });
  const warnings = connection.data ? connectionWarnings(connection.data.running) : [];
  const disable = () => {
    modals.openConfirmModal({
      title: "管理画面を停止しますか？",
      children: (
        <Stack gap="xs">
          <Text size="sm">全員がログアウトし、このアドレスでは開けなくなります。携帯での閲覧と、デスクトップ版からの同期は続きます。</Text>
          <Text size="sm">もう一度使うには、サーバーのPCで次を実行します。</Text>
          <CodeLine label="コマンドをコピー">{"piep-server admin-web --data <置き場所> --enable"}</CodeLine>
        </Stack>
      ),
      labels: { confirm: "管理画面を停止", cancel: "キャンセル" },
      confirmProps: DANGER_CONFIRM,
      onConfirm: () => {
        void confirmed(async () => { await adminApi.disableWeb(); return true; }).then((done) => { if (done) onDisabled(); }).catch(showFailure);
      },
    });
  };
  const data = status.data;
  const fresh = data ? freshVersion(data) : null;
  return (
    <>
      <PageHead
        title="設定"
        {...(!data ? { status: "状態を確認しています" }
          : data.update?.lastError ? { status: "サーバーの更新に問題があります", tone: "bad" as const }
            : fresh ? { status: `${fresh}に更新できます`, sub: `今は${data.version}`, tone: "info" as const }
              : { status: data.serverName, sub: data.version, tone: "ok" as const })}
      />
      <SettingsGroup title="サーバーの更新"><UpdateRows go={go} /></SettingsGroup>
      <NameRow unsaved={unsavedName} />
      <NotifyRows />
      <SettingsGroup title="接続" bare description="変更は、サーバーを再起動すると使われます。">
        {warnings.map((warning) => <Alert key={warning} color="red" variant="light" mb="sm" icon={<Icons.warning size={IconSize.action} />}>{warning}</Alert>)}
        {connection.data?.problem && <Alert color="red" variant="light" mb="sm">{connection.data.problem}</Alert>}
        {connection.isPending ? <Skeleton height={320} radius="lg" /> : !connection.data ? <LoadFailed query={connection} /> : <ConnectionForm state={connection.data} unsaved={unsaved} onRestart={onRestart} />}
      </SettingsGroup>
      <SettingsGroup title="管理画面">
        <SettingRow label="管理画面を停止する" description="携帯での閲覧と同期は続きます" control={<DangerButton onClick={disable}>停止</DangerButton>} />
      </SettingsGroup>
    </>
  );
}
