import { THEME_CHOICES } from "@shared/themeChoices";
import { useEffect, useRef, useState } from "react";
import { Image, Loader, Menu, Modal, NativeSelect, NavLink, UnstyledButton, useMantineColorScheme } from "@mantine/core";
import { modals } from "@mantine/modals";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import piepIcon from "@/assets/icon.svg";
import { PiepLockup } from "@shared/ui/PiepLockup";
import { Icons, IconSize, type LucideIcon } from "@/lib/icons";
import { adminApi } from "./api";
import { EntryCard, LoginForm, TicketEntry, takeTicket } from "./Entry";
import { pageFromName, type AdminPage, type ConnectionDraft } from "./format";
import { AccountPage } from "./pages/AccountPage";
import { AutoSavePage } from "./pages/AutoSavePage";
import { DevicesPage } from "./pages/DevicesPage";
import { LibraryPage } from "./pages/LibraryPage";
import { OverviewPage } from "./pages/OverviewPage";
import { RecordsPage } from "./pages/RecordsPage";
import { RestartDialog, SettingsPage, type Restart } from "./pages/SettingsPage";
import { UpdateHistoryPage } from "./pages/UpdateHistoryPage";
import { WatchesPage } from "./pages/WatchesPage";
import { onSessionExpired } from "./queryClient";
import { useFocusMemory, useScrollMemory } from "./keepPlace";
import { ReauthProvider, showFailure, useStatus } from "./shared";

const PAGES: Array<{ id: AdminPage; label: string; icon: LucideIcon }> = [
  { id: "overview", label: "概要", icon: Icons.home },
  { id: "autosave", label: "自動保存", icon: Icons.updates },
  { id: "library", label: "ライブラリとバックアップ", icon: Icons.library },
  { id: "devices", label: "端末", icon: Icons.phone },
  { id: "records", label: "記録", icon: Icons.history },
  { id: "settings", label: "設定", icon: Icons.settings },
];

/** 開いている窓の上にも出す。裏に回ると、保存を押しても何も起きないように見える。 */
const ABOVE_DIALOGS = 400;

function pageFromHash(): AdminPage {
  return pageFromName(window.location.hash.replace(/^#/, "")) ?? "overview";
}

const THEME_ICONS = { light: Icons.themeLight, dark: Icons.themeDark, auto: Icons.appearance };

/** 自分のアカウント。表示の切り替えとログアウトもここに置く。 */
function AccountMenu({ username, compact, onAccount, onLogout }: { username: string; compact: boolean; onAccount: () => void; onLogout: () => void }) {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const initial = username.slice(0, 1).toUpperCase() || "?";
  return (
    <Menu position={compact ? "bottom-end" : "top-start"} width={compact ? 240 : "target"} offset={6}>
      <Menu.Target>
        {compact ? (
          <UnstyledButton className="adm-avatar-button" aria-label={`${username}（アカウントと表示）`}>
            <span className="adm-avatar" aria-hidden>{initial}</span>
          </UnstyledButton>
        ) : (
          <UnstyledButton className="adm-account" aria-label={`${username}（アカウントと表示）`}>
            <span className="adm-avatar" aria-hidden>{initial}</span>
            <span className="adm-account-text">
              <span className="adm-account-name">{username}</span>
              <span className="adm-account-role">管理者</span>
            </span>
            <Icons.more size={IconSize.menu} className="adm-account-more" aria-hidden />
          </UnstyledButton>
        )}
      </Menu.Target>
      <Menu.Dropdown>
        {compact && <Menu.Label>{username}（管理者）</Menu.Label>}
        <Menu.Item leftSection={<Icons.person size={IconSize.menu} />} onClick={onAccount}>管理者アカウント</Menu.Item>
        <Menu.Divider />
        <Menu.Label>テーマ</Menu.Label>
        {THEME_CHOICES.map(({ value, label }) => { const Icon = THEME_ICONS[value]; return (
          <Menu.Item
            key={value}
            leftSection={<Icon size={IconSize.menu} />}
            rightSection={colorScheme === value ? <Icons.confirm size={IconSize.menu} aria-label="選択中" /> : null}
            closeMenuOnClick={false}
            data-stays
            onClick={() => setColorScheme(value)}
          >{label}</Menu.Item>
        ); })}
        <Menu.Divider />
        <Menu.Item leftSection={<Icons.logout size={IconSize.menu} />} onClick={onLogout}>ログアウト</Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}

function Workspace({ username, onLoggedOut }: { username: string; onLoggedOut: () => void }) {
  const [page, setPage] = useState<AdminPage>(pageFromHash);
  const status = useStatus();
  const [restart, setRestart] = useState<Restart | null>(null);
  const unsavedConnection = useRef<ConnectionDraft | null>(null);
  const unsavedName = useRef<string | null>(null);
  useScrollMemory(page);
  useFocusMemory();
  const go = (next: AdminPage) => {
    if (next === page) return;
    setPage(next);
    window.history.pushState(null, "", `#${next}`);
    window.scrollTo({ top: 0 });
  };
  useEffect(() => {
    const onHash = () => {
      // 前のページの確認の窓が、別のページの上に残らないようにする。
      modals.closeAll();
      setPage(pageFromHash());
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  // 押した物がページと一緒に消えたら、新しいページの見出しへ焦点を移す。
  const shownPage = useRef(page);
  useEffect(() => {
    if (shownPage.current === page) return;
    shownPage.current = page;
    if (document.activeElement && document.activeElement !== document.body) return;
    const heading = document.querySelector<HTMLElement>(".adm-main h1");
    heading?.setAttribute("tabindex", "-1");
    heading?.focus({ preventScroll: true });
  }, [page]);
  const section = page === "update-history" ? "settings" : page === "watches" ? "autosave" : page;
  const logout = async () => {
    try {
      await adminApi.logout();
      onLoggedOut();
    } catch (error) {
      showFailure(error);
    }
  };
  const name = status.data?.serverName ?? "サーバー";
  return (
    <div className="adm app-shell">
      <nav className="adm-nav app-navbar" aria-label="管理の項目">
        <div className="app-nav__brand adm-brand">
          <div className="app-brand"><PiepLockup size={26} /></div>
          <div className="adm-server" title={name}>{name}</div>
        </div>
        <div className="adm-links">
          {PAGES.map(({ id, label, icon: Icon }) => (
            <NavLink
              key={id}
              component="button"
              type="button"
              className="app-nav__link adm-link"
              active={section === id}
              label={label}
              leftSection={<Icon size={IconSize.nav} strokeWidth={1.8} />}
              aria-current={section === id ? "page" : undefined}
              onClick={() => go(id)}
            />
          ))}
        </div>
        <div className="adm-foot">
          <AccountMenu username={username} compact={false} onAccount={() => go("account")} onLogout={() => void logout()} />
        </div>
      </nav>
      <header className="adm-select">
            <Image src={piepIcon} alt="piep" className="app-brand__mark" />
            <NativeSelect
              aria-label="管理の項目"
              style={{ flex: 1, minWidth: 0 }}
              value={section}
              onChange={(event) => go(event.currentTarget.value as AdminPage)}
              data={[...PAGES.map(({ id, label }) => ({ value: id, label })), { value: "account", label: "管理者アカウント" }]}
            />
            <AccountMenu username={username} compact onAccount={() => go("account")} onLogout={() => void logout()} />
      </header>
      <main className="adm-main">
        <div className="adm-body">
          {page === "overview" && <OverviewPage go={go} />}
          {page === "autosave" && <AutoSavePage go={go} />}
          {page === "watches" && <WatchesPage go={go} />}
          {page === "devices" && <DevicesPage />}
          {page === "library" && <LibraryPage onRestart={setRestart} />}
          {page === "records" && <RecordsPage />}
          {page === "settings" && <SettingsPage go={go} onDisabled={onLoggedOut} unsaved={unsavedConnection} unsavedName={unsavedName} onRestart={setRestart} />}
          {page === "update-history" && <UpdateHistoryPage go={go} />}
          {page === "account" && <AccountPage username={username} onLogout={() => void logout()} />}
        </div>
      </main>
      <RestartDialog restart={restart} onDone={() => setRestart(null)} />
    </div>
  );
}

export function AdminApp() {
  const client = useQueryClient();
  const [ticket, setTicket] = useState<string | null>(takeTicket);
  const [notice, setNotice] = useState<string | undefined>();
  const [expired, setExpired] = useState(false);
  const web = useQuery({ queryKey: ["web-state"], queryFn: adminApi.webState, enabled: ticket === null, retry: 2 });
  useEffect(() => onSessionExpired(() => setExpired(true)), []);

  const entered = () => {
    setTicket(null);
    setExpired(false);
    setNotice(undefined);
    void client.invalidateQueries();
  };

  if (ticket !== null) {
    return (
      <TicketEntry
        ticket={ticket}
        onDone={entered}
        onInvalid={(message) => {
          setTicket(null);
          setNotice(message);
        }}
      />
    );
  }
  if (web.isPending) {
    return <div className="adm-entry"><Loader size="sm" aria-label="読み込み中" /></div>;
  }
  if (!web.data?.authenticated) {
    return <EntryCard hasAccount={web.data?.account ?? true} serverName={web.data?.serverName ?? null} notice={notice ?? (web.isError ? "サーバーに届きませんでした。" : undefined)} onDone={entered} />;
  }
  return (
    <ReauthProvider>
      <Workspace username={web.data.username ?? "管理者"} onLoggedOut={() => { client.clear(); setExpired(false); void web.refetch(); }} />
      {/* 画面を消さず上に出す。書きかけの設定を失わない。 */}
      <Modal opened={expired} onClose={() => undefined} withCloseButton={false} closeOnEscape={false} closeOnClickOutside={false} centered zIndex={ABOVE_DIALOGS} title="ログインが切れました">
        <LoginForm onDone={entered} />
      </Modal>
    </ReauthProvider>
  );
}
