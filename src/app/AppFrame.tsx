import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActionIcon,
  AppShell,
  Box,
  Divider,
  Group,
  Image,
  Indicator,
  Kbd,
  Loader,
  Menu,
  Stack,
  Text,
  Tooltip,
  UnstyledButton,
  useComputedColorScheme,
  useMantineColorScheme,
} from "@mantine/core";
import { useDisclosure, useHotkeys, useLocalStorage, useMediaQuery } from "@mantine/hooks";
import { spotlight, type SpotlightActionData } from "@mantine/spotlight";
import { Icons, IconSize } from "@/lib/icons";
import piepIcon from "@/assets/icon.svg";
import { findListPlace, readListPlace, type ListPlace } from "@shared/ui/keptRow";
import { PiepLockup } from "@shared/ui/PiepLockup";
import { useAppNavigate, useAppRouter, type NavigationScrollPolicy, type NavigationType } from "@/app/router";
import { useWorkspace } from "@/app/WorkspaceContext";
import { WorkspaceNav, WorkspaceNavFooter } from "@/app/WorkspaceNav";
import { getIpc } from "@/services/ipc";
import { isRebuildRunning, rebuildPercent, useSearchIndexProgress } from "@/features/search/searchIndexProgress";
import { useAppUpdateNotice } from "@/app/useAppUpdateNotice";
import { useUpdateScheduler } from "@/features/updates/useUpdateScheduler";
import { useServerNotices } from "./useServerNotices";
import { APP_VERSION } from "@/lib/version";
import { PageAssistProvider, type PageAssistRegistration } from "@/app/PageAssistContext";
import { AssistLauncher } from "@/features/assist/AssistLauncher";
import { listenForScrollIntent } from "@/lib/scroll";
import { PageTrailSlot } from "@/app/PageTrail";
import { PageRefreshControl } from "@/app/PageRefreshControl";
import { LibrarySpotlight } from "@/app/LibrarySpotlight";

const RAIL_WIDTH = 62;
const NAVBAR_WIDTH = 194;

function PiepBrand({ collapsed = false, onClick }: { collapsed?: boolean; onClick?: () => void }) {
  return (
    <UnstyledButton className="app-brand" onClick={onClick} aria-label="ホームへ移動">
      {collapsed
        ? <Image src={piepIcon} alt="" className="app-brand__mark" />
        : <PiepLockup size={24} />}
    </UnstyledButton>
  );
}

/**
 * IPC で一覧を読み込む速さは画面ごとに違う。高さが変わるたびに安定を待ち直し、
 * 伸び続ける画面でも復元が終わるように全体の待ち時間に上限を設ける。
 */
const RESTORE_QUIET_MS = 700;
const RESTORE_MAX_MS = 6000;

/** 画面が埋まる途中で一度だけ位置が合うことがあるため、数フレーム続けて確かめる。 */
const RESTORE_STABLE_FRAMES = 5;

/**
 * 戻るときに元の一覧の行へ戻せるよう、位置を履歴の項目ごとに覚える。
 * 同じアドレスを別々に開いた履歴も、それぞれの位置を持つ。
 * タブや絞り込みでクエリだけを書き換える場合は、画面の位置を保つ。
 */
function useScrollRestoration(
  ref: React.RefObject<HTMLElement | null>,
  historyIndex: number,
  pathname: string,
  navigationType: NavigationType,
  navigationScroll: NavigationScrollPolicy,
  navigationId: number,
) {
  const positions = useRef(new Map<number, number>());
  // 一覧で見ていた作品。離れている間に窓の幅が変わって列の数が変わったら、px でなくこちらで戻す。
  const places = useRef(new Map<number, ListPlace>());
  const mark = useCallback((index: number, element: HTMLElement) => {
    positions.current.set(index, element.scrollTop);
    const place = readListPlace(element);
    if (place) places.current.set(index, place);
    else places.current.delete(index);
  }, []);
  const currentIndex = useRef(historyIndex);
  const previousPathname = useRef(pathname);
  const restoring = useRef(false);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    // 復元途中のスクロールを記録すると、復元先として覚えていた位置を上書きしてしまう。
    const remember = () => { if (!restoring.current) mark(currentIndex.current, element); };
    element.addEventListener("scroll", remember, { passive: true });
    return () => {
      remember();
      element.removeEventListener("scroll", remember);
    };
  }, [mark, ref]);

  // 画面が縮んでブラウザーがスクロール位置を補正する前に、記録先を新しい履歴に切り替える。
  // 後から切り替えると、補正で生じたイベントが移動元で覚えた位置を上書きする。
  useLayoutEffect(() => {
    const samePathname = previousPathname.current === pathname;
    previousPathname.current = pathname;
    currentIndex.current = historyIndex;
    const element = ref.current;
    if (!element) return;
    // 同じパスで履歴を足す場合でも、別の棚を開く操作は新しい一覧へ進む。
    // ページ番号で移る操作では文脈を保ち、行の位置は一覧に任せる。
    if (navigationType !== "pop" && navigationScroll === "preserve") {
      if (navigationType === "push") mark(historyIndex, element);
      return;
    }
    // クエリだけの置き換えは同じ画面の操作。別の画面への置き換えは先頭から始める。
    if (navigationScroll !== "top" && navigationType === "replace" && samePathname) return;
    // 一覧の次のページやタブへの移動では、画面が移動先を決める。
    // ここで先頭へ戻すと、作者ページで一覧をめくるたびにプロフィールまで戻る。
    if (navigationScroll !== "top" && navigationType === "push" && samePathname) {
      // ここで位置を記録しておくと、スクロールせず戻ってから進んでも同じ位置に戻れる。
      mark(historyIndex, element);
      return;
    }
    if (navigationType === "push" || navigationType === "replace") {
      // 戻ってから別の画面へ進むと、捨てた履歴の番号が再利用される。
      // パスを変える置き換えでも、前にその番号だった画面の位置を引き継がない。
      positions.current.set(historyIndex, 0);
      places.current.delete(historyIndex);
    }
    const saved = navigationType === "pop" ? positions.current.get(historyIndex) ?? 0 : 0;
    const place = navigationType === "pop" ? places.current.get(historyIndex) : undefined;
    // 行を取得・測定している間は、最初に位置が合った後も高さに応じた補正が起きる。
    // 高さが安定するまで位置の復元を繰り返し、補正のイベントは記録しない。
    // 先頭へ移動する場合も同じ。仮想一覧の測定で、前の作者ページの末尾位置が
    // 一度のスクロールの直後に書き戻されることがある。
    restoring.current = true;
    let frame = 0;
    let held = 0;
    let height = element.scrollHeight;
    let quietSince = performance.now();
    const limit = performance.now() + RESTORE_MAX_MS;
    let stopListening: () => void = () => undefined;
    const stop = () => {
      restoring.current = false;
      cancelAnimationFrame(frame);
      stopListening();
    };
    const apply = () => {
      const target = (place && findListPlace(element, place)) ?? saved;
      element.scrollTo({ top: target, left: 0 });
      const now = performance.now();
      if (element.scrollHeight !== height) { height = element.scrollHeight; quietSince = now; }
      held = Math.abs(element.scrollTop - target) <= 1 ? held + 1 : 0;
      // 位置が数フレーム保たれ、画面の高さも変わらなくなったら復元を終える。
      const settled = held >= RESTORE_STABLE_FRAMES && now - quietSince >= RESTORE_QUIET_MS;
      if (settled || now >= limit) {
        stop();
        return;
      }
      frame = requestAnimationFrame(apply);
    };
    // 利用者がスクロールを始めたら復元を止める。「戻る」ボタンにフォーカスが
    // 残っているときの PageDown も拾えるよう、入力は窓全体で受け取る。
    stopListening = listenForScrollIntent(element, stop);
    // 最小化などで次の描画が止まっても、今の高さで動かせる位置まではすぐに復元する。
    apply();
    return stop;
  }, [historyIndex, navigationId, navigationScroll, navigationType, pathname, ref, mark]);
}

function Navigation({ railed, onNavigate }: { railed: boolean; onNavigate?: () => void }) {
  const navigate = useAppNavigate();
  const go = (path: string) => {
    navigate(path);
    onNavigate?.();
  };

  return (
    <Stack h="100%" gap={0} className="app-nav" data-railed={railed || undefined}>
      <Box className="app-nav__brand"><PiepBrand collapsed={railed} onClick={() => go("/")} /></Box>
      <Divider />
      <WorkspaceNav railed={railed} onNavigate={onNavigate} />
      <WorkspaceNavFooter railed={railed} onNavigate={onNavigate} />
      {!railed && (
        <Group px="sm" py={6} justify="space-between" wrap="nowrap">
          <Group gap={8} wrap="nowrap">
            <Indicator color={!getIpc().isPreview ? "green" : "gray"} size={7} processing={!getIpc().isPreview}>
              <Box w={9} h={9} />
            </Indicator>
            <Text size="xs" c="dimmed">{!getIpc().isPreview ? "デスクトップ" : "プレビュー"}</Text>
          </Group>
          <Text size="xs" c="dimmed">v{APP_VERSION}</Text>
        </Group>
      )}
    </Stack>
  );
}


/**
 * 検索結果が揃う前は、索引更新の進捗を表示して結果が一部であることを知らせる。
 */
function IndexingIndicator() {
  const navigate = useAppNavigate();
  const progress = useSearchIndexProgress();
  if (!isRebuildRunning(progress)) return null;
  const percent = rebuildPercent(progress);
  const label = percent === null
    ? "検索データを更新しています"
    : `検索データを更新しています（${Math.floor(percent)}%）`;
  return (
    <Tooltip label={`${label}。完了までライブラリ検索の結果は一部だけです。`} multiline w={260}>
      <UnstyledButton
        className="indexing-chip"
        aria-label={label}
        onClick={() => navigate("/settings?section=search")}
      >
        <Loader size={13} color="piep" />
        <Text size="xs" fw={650} visibleFrom="sm">
          索引更新中{percent === null ? "" : ` ${Math.floor(percent)}%`}
        </Text>
      </UnstyledButton>
    </Tooltip>
  );
}

export function AppFrame({ children }: { children: ReactNode }) {
  const navigate = useAppNavigate();
  const location = useAppRouter();
  const [mobileOpened, mobile] = useDisclosure(false);
  // 最初の描画で設定を読むと、広いサイドバーを描いてから幅を縮めずに済む。
  const [railed, setRailed] = useLocalStorage({ key: "piep.nav-railed", defaultValue: false, getInitialValueInEffect: false });
  // 狭い窓ではナビゲーションを重ねて開くので、幅を縮める設定は固定表示のときだけ使う。
  const wideEnoughToRail = useMediaQuery("(min-width: 62em)", true);
  const effectiveRailed = railed && wideEnoughToRail;
  const navbarWidth = effectiveRailed ? RAIL_WIDTH : NAVBAR_WIDTH;
  const mainRef = useRef<HTMLElement>(null);
  const [trailSlot, setTrailSlot] = useState<HTMLElement | null>(null);
  const { setColorScheme } = useMantineColorScheme();
  const colorScheme = useComputedColorScheme("light");
  const { epubQueue } = useWorkspace();
  const [pageAssist, setPageAssist] = useState<PageAssistRegistration[]>([]);
  const pageAssistItems = useMemo(() => pageAssist.flatMap((registration) => registration.items), [pageAssist]);
  const pageAssistLabel = pageAssist.length === 1
    ? pageAssist[0].label
    : "この画面で使えるAI機能";

  const pageTitle = useMemo(() => {
    if (location.pathname === "/") return "ホーム";
    if (location.pathname.startsWith("/library")) return "ライブラリ";
    if (location.pathname.startsWith("/save")) return "保存";
    if (location.pathname.startsWith("/reader")) return "リーダー";
    if (location.pathname.startsWith("/editor")) return "エディタ";
    if (location.pathname.startsWith("/works")) return "作品";
    if (location.pathname.startsWith("/people")) return "作者";
    if (location.pathname.startsWith("/series")) return "シリーズ";
    // 抜けていた。コレクションを開くと窓の題が「piep・piep」になっていた。
    if (location.pathname.startsWith("/collections")) return "コレクション";
    if (location.pathname.startsWith("/epub/templates")) return "テンプレートスタジオ";
    if (location.pathname.startsWith("/epub")) return "EPUBキュー";
    if (location.pathname.startsWith("/updates")) return "新作・改稿";
    if (location.pathname.startsWith("/operations")) return "処理状況";
    if (location.pathname.startsWith("/settings")) return "設定";
    return "piep";
  }, [location.pathname]);

  // 開いた直後から、スペースや PageDown で本文を送れるようにする。画面が自分で選んだ所は奪わない。
  useEffect(() => {
    if (document.activeElement === document.body) mainRef.current?.focus({ preventScroll: true });
  }, [location.pathname]);

  useEffect(() => { document.title = `${pageTitle}・piep`; }, [pageTitle]);
  // 自動の更新確認は、どの画面を開いていても回っていてほしい。
  useUpdateScheduler();
  // こちらは piep 自身の版。見つけたら知らせるだけで、入れ替えは押させる。
  useAppUpdateNotice(() => navigate("/settings?section=about"));
  useServerNotices(navigate);
  useScrollRestoration(mainRef, location.historyIndex, location.pathname, location.navigationType, location.navigationScroll, location.navigationId);
  useHotkeys([
    ["mod+K", () => spotlight.open()],
    ["mod+P", () => spotlight.open()],
    ["mod+L", () => navigate("/library", { scroll: "top" })],
    ["mod+,", () => navigate("/settings")],
    ["mod+shift+S", () => navigate("/save/pixiv")],
  ]);

  const actions: SpotlightActionData[] = [
    { id: "home", label: "ホームを開く", description: "状況と最近の保存", group: "画面を開く", onClick: () => navigate("/"), leftSection: <Icons.home size={IconSize.nav} /> },
    { id: "library", label: "ライブラリを開く", description: "作品・作者・シリーズ・コレクション", group: "画面を開く", onClick: () => navigate("/library", { scroll: "top" }), leftSection: <Icons.library size={IconSize.nav} /> },
    { id: "save-pixiv", label: "pixivから保存", description: "内蔵ブラウザを開く", group: "保存と書き出し", onClick: () => navigate("/save/pixiv"), leftSection: <Icons.collect size={IconSize.nav} /> },
    { id: "save-fanbox", label: "FANBOXから保存", description: "内蔵ブラウザを開く", group: "保存と書き出し", onClick: () => navigate("/save/fanbox"), leftSection: <Icons.collect size={IconSize.nav} /> },
    { id: "epub", label: `EPUBキューを開く${epubQueue.length ? `（${epubQueue.length}件）` : ""}`, description: "書き出しを設定", group: "保存と書き出し", onClick: () => navigate("/epub"), leftSection: <Icons.epub size={IconSize.nav} /> },
    { id: "epub-templates", label: "テンプレートスタジオを開く", description: "EPUBの見た目と構成を編集", group: "保存と書き出し", onClick: () => navigate("/epub/templates"), leftSection: <Icons.epubTemplate size={IconSize.nav} /> },
    { id: "updates", label: "新作・改稿を開く", description: "新作と改稿を確認", group: "管理", onClick: () => navigate("/updates"), leftSection: <Icons.updates size={IconSize.nav} /> },
    { id: "operations", label: "処理状況を開く", description: "進行状況・再試行・ログ", group: "管理", onClick: () => navigate("/operations"), leftSection: <Icons.history size={IconSize.nav} /> },
    { id: "diagnostics", label: "ライブラリを診断", description: "保存状態・容量・検索の速さを調べる", group: "管理", onClick: () => navigate("/settings?section=diagnostics"), leftSection: <Icons.diagnostics size={IconSize.nav} /> },
    { id: "settings", label: "設定を開く", description: "接続・外観・ライブラリ", group: "管理", onClick: () => navigate("/settings"), leftSection: <Icons.settings size={IconSize.nav} /> },

  ];

  return (
    <PageAssistProvider onChange={setPageAssist}>
      <>
      {/* 普通の #main-content へのリンクは、このアプリの hash による経路を置き換えてしまう。 */}
      <button type="button" className="skip-link" onClick={() => mainRef.current?.focus()}>本文へ移動</button>
      <AppShell
        header={{ height: 48 }}
        navbar={{ width: navbarWidth, breakpoint: "md", collapsed: { mobile: !mobileOpened } }}
        padding={0}
        className="app-shell"
        // 選択操作列や読書のページ送りは、この幅を基準に本文領域の中央へ置く。
        style={{ "--piep-sidebar-width": `${navbarWidth}px` } as React.CSSProperties}
      >
        <AppShell.Header className="app-header">
          <Group h="100%" px={{ base: "sm", md: "md" }} justify="space-between" wrap="nowrap">
            <Group gap="sm" wrap="nowrap" className="app-header__left">
              <ActionIcon
                onClick={mobile.toggle}
                hiddenFrom="md"
                variant="subtle"
                color="gray"
                aria-label={mobileOpened ? "サイドバーを閉じる" : "サイドバーを開く"}
                aria-controls="app-navigation"
                aria-expanded={mobileOpened}
              >{mobileOpened ? <Icons.sidebarClose size={IconSize.nav} /> : <Icons.sidebarOpen size={IconSize.nav} />}</ActionIcon>
              {/* 狭いウィンドウでハンバーガーが出るのと同じ位置に置き、サイドバーの操作がいつも
                  同じ場所にあるようにする。別の横線の図ではなくパネルの図にするのは、
                  2 つ目のアプリのメニューに見えないようにするため。 */}
              <Tooltip label={effectiveRailed ? "サイドバーを開く" : "サイドバーをたたむ"}>
                <ActionIcon
                  visibleFrom="md"
                  variant="subtle"
                  color="gray"
                  aria-label={effectiveRailed ? "サイドバーを開く" : "サイドバーをたたむ"}
                  aria-expanded={!effectiveRailed}
                  onClick={() => setRailed((value) => !value)}
                >
                  {effectiveRailed ? <Icons.sidebarOpen size={IconSize.nav} /> : <Icons.sidebarClose size={IconSize.nav} />}
                </ActionIcon>
              </Tooltip>
              {/* デスクトップのウィンドウにはブラウザーの操作部がないので、狭い幅で履歴の操作を
                  隠すと戻る手段がなくなる。履歴の端では薄くする。押せそうに光っているのに
                  何も起きないと、アプリが固まったように見える。 */}
              <Group gap={4} wrap="nowrap">
                <Group gap={6} wrap="nowrap" className="app-history-controls">
                <Tooltip label="戻る"><ActionIcon variant="subtle" color="gray" aria-label="前の画面へ戻る" disabled={!location.canGoBack} onClick={() => navigate(-1)}><Icons.back size={IconSize.nav} /></ActionIcon></Tooltip>
                <Tooltip label="進む"><ActionIcon variant="subtle" color="gray" aria-label="次の画面へ進む" disabled={!location.canGoForward} onClick={() => navigate(1)}><Icons.forward size={IconSize.nav} /></ActionIcon></Tooltip>
                <PageRefreshControl />
                </Group>
                <Divider orientation="vertical" h={20} mx={6} visibleFrom="md" />
              </Group>
              <div className="app-header__place">
                <div ref={setTrailSlot} className="app-header__trail" />
                <Text size="sm" fw={680} className="app-header__title">{pageTitle}</Text>
              </div>
            </Group>
            <Group gap={6} wrap="nowrap">
              <IndexingIndicator />
              <Tooltip label="検索または移動（Ctrl K）">
                <UnstyledButton className="app-search" aria-label="検索または移動" onClick={() => spotlight.open()}>
                  <Icons.search size={IconSize.nav} aria-hidden />
                  <span className="app-search__label">検索・移動</span>
                  <Kbd size="xs" className="app-search__key">Ctrl K</Kbd>
                </UnstyledButton>
              </Tooltip>
              {/* 毎日使うのは検索なので先頭に置く。ページごとの AI の道具は、同じ固定ヘッダーの隣に置き、
                  使えないときは消さずに灰色で出して、設定が要ることを伝える。 */}
              {/* 並びの他の押しボタンと同じ大きさ。ここだけ一回り大きかった。 */}
              <AssistLauncher
                placement="header"
                size="md"
                label={pageAssistLabel}
                items={pageAssistItems}
              />
              <Tooltip label={colorScheme === "dark" ? "ライトモード" : "ダークモード"}>
                <ActionIcon variant="subtle" color="gray" aria-label={colorScheme === "dark" ? "ライトモードに切替" : "ダークモードに切替"} onClick={() => setColorScheme(colorScheme === "dark" ? "light" : "dark")}>
                  {colorScheme === "dark" ? <Icons.themeLight size={IconSize.nav} /> : <Icons.themeDark size={IconSize.nav} />}
                </ActionIcon>
              </Tooltip>
              <Menu position="bottom-end" width={220}>
                <Menu.Target>
                  <Tooltip label="メニュー"><ActionIcon variant="subtle" color="gray" aria-label="アプリメニュー"><Icons.appMenu size={IconSize.nav} /></ActionIcon></Tooltip>
                </Menu.Target>
                {/* ナビゲーションにないものだけを置く。 */}
                <Menu.Dropdown>
                  <Menu.Item leftSection={<Icons.settings size={IconSize.menu} />} rightSection={<Kbd size="xs">Ctrl ,</Kbd>} onClick={() => navigate("/settings")}>設定</Menu.Item>
                  <Menu.Item leftSection={<Icons.help size={IconSize.menu} />} onClick={() => navigate("/settings?section=about")}>piepについて</Menu.Item>
                </Menu.Dropdown>
              </Menu>
            </Group>
          </Group>
        </AppShell.Header>
        <AppShell.Navbar className="app-navbar" id="app-navigation">
          <Navigation railed={effectiveRailed} onNavigate={mobile.close} />
        </AppShell.Navbar>
        <AppShell.Main ref={mainRef} id="main-content" className="app-main" tabIndex={-1}>
          <PageTrailSlot value={trailSlot}>{children}</PageTrailSlot>
        </AppShell.Main>
      </AppShell>
      <LibrarySpotlight actions={actions} />
      </>
    </PageAssistProvider>
  );
}
