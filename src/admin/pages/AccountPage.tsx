import { THEME_CHOICES } from "@shared/themeChoices";
import { formatFreshness } from "@shared/format";
import { useState } from "react";
import { Alert, Button, SegmentedControl, Skeleton, Text, useMantineColorScheme, type MantineColorScheme } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";
import { SettingRow } from "@/components/SettingRow";
import { SettingsGroup } from "@/features/settings/SettingsParts";
import { Icons, IconSize } from "@/lib/icons";
import { adminApi, failureMessage, type AdminSession } from "../api";
import { NewPasswordFields, newPasswordReady } from "../Entry";
import { LoadFailed, PageHead, showFailure, useReauth } from "../shared";

/** ブラウザの名前を読める形にする。正確さより見分けやすさを優先する。 */
function browserLabel(agent: string | null): string {
  if (!agent) return "不明なブラウザ";
  const browser = /Edg\//.test(agent) ? "Edge" : /Firefox\//.test(agent) ? "Firefox" : /Chrome\//.test(agent) ? "Chrome" : /Safari\//.test(agent) ? "Safari" : "ブラウザ";
  const system = /Android/.test(agent) ? "Android" : /iPhone|iPad/.test(agent) ? "iOS" : /Windows/.test(agent) ? "Windows" : /Mac OS/.test(agent) ? "Mac" : /Linux/.test(agent) ? "Linux" : null;
  return system ? `${browser}（${system}）` : browser;
}

function PasswordForm() {
  const { confirmed } = useReauth();
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const ready = newPasswordReady(password, again);
  const submit = async () => {
    setPending(true);
    setProblem(null);
    try {
      const value = password;
      const done = await confirmed(async () => { await adminApi.changePassword(value); return true; });
      if (done) {
        setPassword("");
        setAgain("");
        notifications.show({ message: "パスワードを変更しました。ほかのブラウザはログアウトしました。" });
      }
    } catch (error) {
      setProblem(failureMessage(error));
    } finally {
      setPending(false);
    }
  };
  return (
    <SettingsGroup title="パスワード" description="変更すると、このブラウザのほかはログアウトします。">
      <form className="adm-password" onSubmit={(event) => { event.preventDefault(); if (ready) void submit(); }}>
        <div className="adm-password__fields"><NewPasswordFields label="新しいパスワード" password={password} again={again} onPassword={setPassword} onAgain={setAgain} /></div>
        {problem && <Alert color="red" variant="light">{problem}</Alert>}
        <Button type="submit" ml="auto" loading={pending} disabled={!ready}>パスワードを変更</Button>
      </form>
    </SettingsGroup>
  );
}

function SessionTable({ sessions, currentId, onEnd }: { sessions: AdminSession[]; currentId: string | null; onEnd: (session: AdminSession) => void }) {
  return (
    <table className="adm-table" aria-label="ログイン中のブラウザ">
      <thead><tr><th>ブラウザ</th><th data-only-wide>接続元</th><th className="adm-end" data-only-wide>ログイン</th><th className="adm-end" data-only-wide>最後の操作</th><th aria-label="操作" /></tr></thead>
      <tbody>
        {sessions.map((session) => {
          const current = session.id === currentId;
          const name = browserLabel(session.label);
          return (
            <tr key={session.id}>
              <td><b>{name}</b>{current && <small>このブラウザ</small>}<small data-only-narrow>{session.ip ?? "不明"}・最後の操作 {formatFreshness(session.lastSeenAt)}</small></td>
              <td className="adm-num" data-only-wide data-tone="dim">{session.ip ?? "不明"}</td>
              <td className="adm-end" data-only-wide>{formatFreshness(session.createdAt)}</td>
              <td className="adm-end" data-only-wide>{formatFreshness(session.lastSeenAt)}</td>
              <td className="adm-act adm-act--text">{!current && <DangerButton size="xs" aria-label={`${name}・接続元 ${session.ip ?? "不明"}をログアウト`} onClick={() => onEnd(session)}>ログアウト</DangerButton>}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function AccountPage({ username, onLogout }: { username: string; onLogout: () => void }) {
  const client = useQueryClient();
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const sessions = useQuery({ queryKey: ["sessions"], queryFn: adminApi.sessions, refetchInterval: 30_000 });
  const endSession = (session: AdminSession) => modals.openConfirmModal({
    title: `${browserLabel(session.label)}をログアウトさせますか？`,
    children: <><Text size="sm" mb="xs">接続元 {session.ip ?? "不明"}・最後の操作 {formatFreshness(session.lastSeenAt)}</Text><Text size="sm">そのブラウザで使うには、もう一度ログインが必要です。</Text></>,
    labels: { confirm: "ログアウト", cancel: "キャンセル" },
    confirmProps: DANGER_CONFIRM,
    onConfirm: () => {
      void adminApi.endSession(session.id).then(() => client.invalidateQueries({ queryKey: ["sessions"] })).catch(showFailure);
    },
  });
  return (
    <>
      <PageHead title="管理者アカウント" status={`${username}でログインしています`} actions={<Button variant="default" leftSection={<Icons.logout size={IconSize.menu} />} onClick={onLogout}>ログアウト</Button>} />
      <SettingsGroup title="ログイン中のブラウザ" bare description="見覚えのないブラウザがあるときは、ログアウトさせてからパスワードを変更してください。">
        {sessions.isPending ? <Skeleton height={120} radius="lg" /> : sessions.isError ? <LoadFailed query={sessions} /> : <SessionTable sessions={sessions.data.sessions} currentId={sessions.data.currentId} onEnd={endSession} />}
      </SettingsGroup>
      <PasswordForm />
      <SettingsGroup title="表示">
        <SettingRow label="テーマ" descriptionId="theme" description="このブラウザだけに使います" control={<SegmentedControl aria-label="テーマ" aria-describedby="theme" value={colorScheme} onChange={(value) => setColorScheme(value as MantineColorScheme)} data={[...THEME_CHOICES]} />} />
      </SettingsGroup>
    </>
  );
}
