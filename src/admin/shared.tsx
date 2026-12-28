import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Group, Modal, PasswordInput, Stack, Text, TextInput, Title } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQuery } from "@tanstack/react-query";
import { Icons, IconSize } from "@/lib/icons";
import { adminApi, ApiFailure, failureMessage, type AdminStatus } from "./api";
import { notifyIfExpired } from "./queryClient";

/** ページの見出し。操作は見出しの右に並べ、説明は見出しの下に置く。 */
export function PageHead({ title, lead, children }: { title: string; lead?: ReactNode; children?: ReactNode }) {
  return (
    <header className="adm-head">
      <div className="adm-head-text">
        <Title order={1} className="adm-title">{title}</Title>
        {lead && <Text className="adm-lead">{lead}</Text>}
      </div>
      {children && <Group gap={8} wrap="nowrap" className="adm-head-actions">{children}</Group>}
    </header>
  );
}

export function Card({ title, lead, side, flush, children }: { title?: string; lead?: ReactNode; side?: ReactNode; flush?: boolean; children: ReactNode }) {
  return (
    <section className="adm-card" data-flush={flush || undefined} aria-label={title}>
      {title && (
        <div className="adm-card-head">
          <div className="adm-card-title">
            <span>{title}</span>
            {lead && <span className="adm-card-lead">{lead}</span>}
          </div>
          {side && <div className="adm-card-side">{side}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function Facts({ items }: { items: Array<[string, ReactNode]> }) {
  return (
    <dl className="adm-facts" style={{ margin: 0 }}>
      {items.map(([label, value]) => (
        <div key={label} style={{ display: "contents" }}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** 時刻の欄。時計は左に置き、欄のどこを押しても選べるようにする。 */
export function TimeField({ label, value, disabled, onChange, onCommit }: { label: string; value: string; disabled: boolean; onChange: (value: string) => void; onCommit?: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <TextInput
      ref={input}
      type="time"
      label={label}
      w={150}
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
            <Text size="sm">大事な操作なので、もう一度パスワードを入力してください。</Text>
            <PasswordInput label="パスワード" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.currentTarget.value)} error={problem} data-autofocus />
            <Group justify="flex-end" gap={8}>
              <Button variant="default" onClick={() => finish(false)}>キャンセル</Button>
              <Button type="submit" loading={pending} disabled={!password}>確認</Button>
            </Group>
          </Stack>
        </form>
      </Modal>
    </ReauthContext.Provider>
  );
}
