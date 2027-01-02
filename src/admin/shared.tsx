import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ActionIcon, Button, Group, Loader, Modal, PasswordInput, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQuery } from "@tanstack/react-query";
import { SettingsHead } from "@/features/settings/SettingsParts";
import { Icons, IconSize } from "@/lib/icons";
import { adminApi, ApiFailure, failureMessage, type AdminStatus } from "./api";
import { notifyIfExpired } from "./queryClient";

type HeadProps = Parameters<typeof SettingsHead>[0];

/** 更新の間に届かなくなってから、止まったかもしれないと知らせるまで。 */
const UPDATE_LIMIT_MS = 150_000;

/** ページの頭。サーバーに届かない間と更新の間は、どのページでも状態の一行をそれに替える。 */
export function PageHead(props: HeadProps) {
  const status = useStatus();
  const phase = status.data?.update?.phase;
  // 一度も読めていない間は、聞き直すたびに失敗の印が消える。前に失敗していれば、届いていないままとして扱う。
  const failed = status.data ? status.isError : status.errorUpdateCount > 0;
  const unreachable = failed && !(status.error instanceof ApiFailure);
  if (phase?.state === "applying" && failed && Date.now() - status.dataUpdatedAt > UPDATE_LIMIT_MS) {
    return <SettingsHead {...props} tone="bad" icon={undefined} status="更新に時間がかかっています" sub="まだ接続できません。サーバーのPCを確認してください" />;
  }
  if (phase?.state === "applying") {
    return <SettingsHead {...props} tone="plain" icon={<Loader size={14} />} status={`サーバーを${phase.version}に更新しています`} sub="数十秒ほど操作できません。戻ったら続けます" />;
  }
  if (unreachable) {
    return <SettingsHead {...props} tone="bad" icon={undefined} status="サーバーに接続できません" sub={status.data ? "最後に読み込んだ内容を表示しています" : "接続できるまで、繰り返し確認します"} />;
  }
  return <SettingsHead {...props} />;
}

/** 名前と値の一覧。値は右端にそろえる。 */
export function Facts({ items }: { items: Array<[string, ReactNode, tone?: "bad"]> }) {
  return (
    <dl className="adm-facts">
      {items.map(([label, value, tone]) => <div key={label}><dt>{label}</dt><dd data-tone={tone}>{value}</dd></div>)}
    </dl>
  );
}

export async function copyText(text: string, done = "コピーしました"): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    notifications.show({ message: done });
  } catch {
    notifications.show({ color: "red", message: "コピーできませんでした" });
  }
}

/** 実行するコマンドや登録文字列。押すとコピーできる。 */
export function CodeLine({ children, label = "コピー" }: { children: string; label?: string }) {
  return (
    <div className="adm-code-line">
      <span className="adm-code">{children}</span>
      <ActionIcon size={36} variant="default" aria-label={label} onClick={() => void copyText(children)}><Icons.copy size={IconSize.menu} /></ActionIcon>
    </div>
  );
}

export function showFailure(error: unknown): void {
  notifyIfExpired(error);
  if (error instanceof ApiFailure && error.status === 401) return;
  notifications.show({ color: "red", message: failureMessage(error) });
}

/** 全ページで読む状況。止まっている間も最後の内容を残す。 */
export function useStatus() {
  return useQuery<AdminStatus>({
    queryKey: ["status"],
    queryFn: adminApi.status,
    refetchInterval: (query) => {
      const phase = query.state.data?.update?.phase.state;
      // 止まるのを待つ間は、止まったことがすぐ分かるようにする。
      return query.state.status === "error" || query.state.data?.backup?.stopping || phase === "applying" || phase === "checking" ? 2_000 : 15_000;
    },
    refetchIntervalInBackground: false,
  });
}

interface ReauthContextValue {
  /** 大事な操作を通す。パスワードを聞き直されたら、入力のあとにもう一度試す。 */
  confirmed: <T>(action: () => Promise<T>) => Promise<T | undefined>;
  /** パスワードを聞いている間。下の入力の窓は、この間 Esc で閉じない。 */
  asking: boolean;
}

const ReauthContext = createContext<ReauthContextValue | null>(null);

export function useReauth(): ReauthContextValue {
  const value = useContext(ReauthContext);
  if (!value) throw new Error("ReauthProvider が必要です");
  return value;
}

/** 入力の窓の上に開いても隠れない高さ。 */
const ABOVE_FORMS = 300;
/** 窓が閉じる動きと、無効になったボタンが戻るのを待つ。 */
const FOCUS_RETURN_MS = 260;

/** 読み込めなかったときの一行。理由と、やり直す押し所を一緒に出す。 */
export function LoadFailed({ query }: { query: { error: unknown; isFetching: boolean; refetch: () => unknown } }) {
  return (
    <Group className="adm-none" gap={12} justify="space-between">
      <Text size="sm">{query.error ? failureMessage(query.error) : "読み込めませんでした。"}</Text>
      <Button size="xs" variant="default" loading={query.isFetching} onClick={() => void query.refetch()}>再試行</Button>
    </Group>
  );
}

export function ReauthProvider({ children }: { children: ReactNode }) {
  const [opened, setOpened] = useState(false);
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // 閉じる Esc を、下の入力の窓まで受け取らせない。同じ押下の処理が終わってから戻す。
  const [lingering, setLingering] = useState(false);
  useEffect(() => {
    if (opened) { setLingering(true); return; }
    const timer = window.setTimeout(() => setLingering(false));
    return () => window.clearTimeout(timer);
  }, [opened]);
  // 押したボタンは送信中に無効になり、焦点が外れる。確認をやめたら、元の所か、窓の外で最後に居た所へ戻す。
  const origin = useRef<HTMLElement | null>(null);
  const outside = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const remember = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && !event.target.closest("[role=dialog],[role=alertdialog]")) outside.current = event.target;
    };
    document.addEventListener("focusin", remember);
    return () => document.removeEventListener("focusin", remember);
  }, []);
  const waiting = useRef<{ result: Promise<boolean>; resolve: (passed: boolean) => void } | null>(null);

  useEffect(() => () => {
    waiting.current?.resolve(false);
    waiting.current = null;
  }, []);

  const ask = useCallback(() => {
    if (waiting.current) return waiting.current.result;
    let resolve!: (passed: boolean) => void;
    const result = new Promise<boolean>((complete) => { resolve = complete; });
    waiting.current = { result, resolve };
    setPassword("");
    setProblem(null);
    setOpened(true);
    return result;
  }, []);

  const confirmed = useCallback(async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
    const pressed = document.activeElement;
    try {
      return await action();
    } catch (error) {
      if (!(error instanceof ApiFailure && error.code === "reauth_required")) throw error;
    }
    origin.current = pressed instanceof HTMLElement ? pressed : null;
    if (!(await ask())) {
      window.setTimeout(() => {
        if (document.activeElement !== document.body) return;
        [origin.current, outside.current].find((element) => element?.isConnected && !element.matches(":disabled, [inert] *"))?.focus();
      }, FOCUS_RETURN_MS);
      return undefined;
    }
    return action();
  }, [ask]);

  const finish = (passed: boolean) => {
    const request = waiting.current;
    waiting.current = null;
    setOpened(false);
    setPassword("");
    setPending(false);
    request?.resolve(passed);
  };

  // 「戻る」でページを移ったら、前のページの確認は取りやめる。
  useEffect(() => {
    const cancel = () => { if (waiting.current) finish(false); };
    window.addEventListener("hashchange", cancel);
    return () => window.removeEventListener("hashchange", cancel);
  });

  const submit = async () => {
    const request = waiting.current;
    if (!request || pending) return;
    setPending(true);
    setProblem(null);
    try {
      await adminApi.reauth(password);
    } catch (error) {
      if (waiting.current === request) {
        setProblem(failureMessage(error));
        setPending(false);
      }
      return;
    }
    // 送信中に閉じた窓の応答で、次の窓を閉じない。
    if (waiting.current === request) finish(true);
  };

  return (
    <ReauthContext.Provider value={{ confirmed, asking: opened || lingering }}>
      {children}
      <Modal opened={opened} onClose={() => finish(false)} title="パスワードの確認" centered zIndex={ABOVE_FORMS}>
        <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <Stack gap="md">
            <Text size="sm">この操作には、パスワードの入力が必要です。</Text>
            <PasswordInput label="パスワード" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.currentTarget.value)} error={problem} data-autofocus />
            <Group justify="flex-end" gap={8}>
              <Button variant="default" onClick={() => finish(false)}>キャンセル</Button>
              <Button type="submit" loading={pending} disabled={!password}>続ける</Button>
            </Group>
          </Stack>
        </form>
      </Modal>
    </ReauthContext.Provider>
  );
}
