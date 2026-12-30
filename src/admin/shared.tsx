import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ActionIcon, Button, Group, Loader, Modal, PasswordInput, Stack, Text, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQuery } from "@tanstack/react-query";
import { SettingsHead } from "@/features/settings/SettingsParts";
import { Icons, IconSize } from "@/lib/icons";
import { adminApi, ApiFailure, failureMessage, type AdminStatus } from "./api";
import { notifyIfExpired } from "./queryClient";

type HeadProps = Parameters<typeof SettingsHead>[0];

/** ページの頭。サーバーに届かない間と更新の間は、どのページでも状態の一行をそれに替える。 */
export function PageHead(props: HeadProps) {
  const status = useStatus();
  const phase = status.data?.update?.phase;
  const unreachable = status.isError && !(status.error instanceof ApiFailure);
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

/** 時刻の欄。時計は左に置き、欄のどこを押しても選べるようにする。 */
export function TimeField({ label, hideLabel = false, value, disabled, onChange, onCommit }: { label: string; hideLabel?: boolean; value: string; disabled: boolean; onChange: (value: string) => void; onCommit?: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <TextInput
      ref={input}
      type="time"
      label={hideLabel ? undefined : label}
      aria-label={hideLabel ? label : undefined}
      w={118}
      className="adm-time"
      leftSection={<Icons.pending size={IconSize.action} />}
      disabled={disabled}
      value={value}
      onChange={(event) => onChange(event.currentTarget.value)}
      onClick={() => {
        try {
          input.current?.showPicker();
        } catch {
          // 選ぶ窓を出せないブラウザでは、打って入れる。
        }
      }}
      onBlur={onCommit}
    />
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
      return query.state.status === "error" || phase === "applying" || phase === "checking" ? 2_000 : 15_000;
    },
    refetchIntervalInBackground: false,
  });
}

interface ReauthContextValue {
  /** 大事な操作を通す。パスワードを聞き直されたら、入力のあとにもう一度試す。 */
  confirmed: <T>(action: () => Promise<T>) => Promise<T | undefined>;
}

const ReauthContext = createContext<ReauthContextValue | null>(null);

export function useReauth(): ReauthContextValue {
  const value = useContext(ReauthContext);
  if (!value) throw new Error("ReauthProvider が必要です");
  return value;
}

export function ReauthProvider({ children }: { children: ReactNode }) {
  const [opened, setOpened] = useState(false);
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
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
    try {
      return await action();
    } catch (error) {
      if (!(error instanceof ApiFailure && error.code === "reauth_required")) throw error;
    }
    if (!(await ask())) return undefined;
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
    <ReauthContext.Provider value={{ confirmed }}>
      {children}
      <Modal opened={opened} onClose={() => finish(false)} title="パスワードの確認" centered>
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
