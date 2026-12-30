import { Suspense, lazy, useEffect, useState } from "react";
import { useReadingFontVariable } from "@/features/reader/readingFont";
import { Button, Center, Loader, Text, useMantineColorScheme } from "@mantine/core";
import { modals } from "@mantine/modals";
import { AppErrorBoundary } from "@/app/AppErrorBoundary";
import { AppFrame } from "@/app/AppFrame";
import { AppRouter, matchPath, useAppRouter } from "@/app/router";
import { WorkspaceProvider } from "@/app/WorkspaceContext";
import { installCloseGuard, unsavedWorkSaver } from "@/lib/unsavedGuard";
import { useQueryClient } from "@tanstack/react-query";
import { subscribeTauriEvent } from "@/services/eventBus";
import { isTauriRuntime } from "@/services/dbApi";
import { rememberWindowColorScheme } from "@/services/startupApi";
import { loadAdvancedSettings } from "@/lib/advancedSettings";
import { useIncompleteSaveRepair } from "@/features/updates/repairIncompleteSaves";
import { invalidateWorkFlagViews } from "@/features/library/workSetInvalidation";
import { invalidateShelf } from "@/features/library/shelf";
import { ActionRow } from "@/components/ActionRow";
import { DANGER_CONFIRM, DangerButton } from "@/components/DangerButton";

const DashboardPage = lazy(() => import("@/features/dashboard/DashboardPage"));
const LibraryPage = lazy(() => import("@/features/library/LibraryPage"));
const WorkPage = lazy(() => import("@/features/library/WorkPage"));
const EntityPage = lazy(() => import("@/features/library/EntityPage"));
const CollectionPage = lazy(() => import("@/features/collections/CollectionPage"));
const ReaderPage = lazy(() => import("@/features/reader/ReaderPage"));
const EditorPage = lazy(() => import("@/features/editor/EditorPage"));
const SavePage = lazy(() => import("@/features/save/SavePage"));
const EpubPage = lazy(() => import("@/features/epub/EpubPage"));
const TemplateStudioPage = lazy(() => import("@/features/epub/TemplateStudioPage"));
const UpdatesPage = lazy(() => import("@/features/updates/UpdatesPage"));
const OperationsPage = lazy(() => import("@/features/jobs/OperationsPage"));
const SettingsPage = lazy(() => import("@/features/settings/SettingsPage"));

function RouteFallback() {
  return <Center h="100%" role="status" aria-live="polite"><Loader size="sm" aria-hidden /><Text className="visually-hidden">画面を読み込んでいます</Text></Center>;
}

function CurrentRoute() {
  const { pathname } = useAppRouter();
  if (pathname === "/") return <DashboardPage />;
  if (pathname === "/library") return <LibraryPage />;
  if (matchPath("/works/:workId", pathname)) return <WorkPage />;
  if (matchPath("/people/:source/:sourceKey", pathname)) return <EntityPage kind="person" />;
  if (matchPath("/series/:source/:sourceKey", pathname)) return <EntityPage kind="series" />;
  if (matchPath("/collections/:collectionId?", pathname)) return <CollectionPage />;
  if (matchPath("/reader/:workId", pathname)) return <ReaderPage />;
  if (matchPath("/editor/:workId", pathname)) return <EditorPage />;
  if (matchPath("/save/:source?", pathname)) return <SavePage />;
  if (pathname === "/epub") return <EpubPage />;
  if (pathname === "/epub/templates") return <TemplateStudioPage />;
  if (pathname === "/updates") return <UpdatesPage />;
  if (pathname === "/operations") return <OperationsPage />;
  if (pathname === "/settings") return <SettingsPage />;
  return <DashboardPage />;
}

/**
 * 書きかけを残したまま離れるときの確認。保存できる作業だけなら、保存してから進む道も出す。
 * 保存に失敗したら離れない（理由はその画面に出る）。
 */
function confirmLeave(scope: "close" | "navigate"): Promise<boolean> {
  const closing = scope === "close";
  const save = unsavedWorkSaver(scope);
  const leave = closing ? "保存せずに終了" : "保存せずに移動";
  return new Promise((resolve) => {
    if (!save) {
      modals.openConfirmModal({
        title: closing ? "保存していない変更があります" : "この画面を離れますか？",
        children: <Text size="sm">{closing ? "終了すると編集中の内容は失われます。閉じてよろしいですか？" : "処理中の作業または保存していない変更があります。移動すると現在の作業内容が失われる可能性があります。"}</Text>,
        labels: { confirm: closing ? leave : "破棄して移動", cancel: closing ? "アプリに戻る" : "この画面に残る" },
        confirmProps: DANGER_CONFIRM,
        onConfirm: () => resolve(true),
        onCancel: () => resolve(false),
        onClose: () => resolve(false),
      });
      return;
    }
    const id = modals.open({
      title: "保存していない変更があります",
      children: <LeaveChoices
        leave={leave}
        save={closing ? "保存して終了" : "保存して移動"}
        onStay={() => modals.close(id)}
        onLeave={() => { resolve(true); modals.close(id); }}
        onSave={async () => { resolve(await save().catch(() => false)); modals.close(id); }}
      />,
      onClose: () => resolve(false),
    });
  });
}

function LeaveChoices({ leave, save, onStay, onLeave, onSave }: { leave: string; save: string; onStay: () => void; onLeave: () => void; onSave: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  return <>
    <Text size="sm">保存せずに離れると、最後に保存した後の変更は失われます。</Text>
    <ActionRow mt="md">
      <Button variant="default" disabled={saving} onClick={onStay}>キャンセル</Button>
      <DangerButton disabled={saving} onClick={onLeave}>{leave}</DangerButton>
      <Button data-autofocus loading={saving} onClick={() => { setSaving(true); void onSave(); }}>{save}</Button>
    </ActionRow>
  </>;
}

const confirmDiscardOnClose = () => confirmLeave("close");
const confirmDiscardOnNavigation = () => confirmLeave("navigate");

function AppContent() {
  useIncompleteSaveRepair();
  useReadingFontVariable();
  const { pathname } = useAppRouter();
  const queryClient = useQueryClient();
  const { colorScheme } = useMantineColorScheme();
  useEffect(() => {
    // 詳細設定のうち画面で使う値（読む速さ・処理の記録の件数）。読めなければ既定のまま。
    void loadAdvancedSettings();
  }, []);
  useEffect(() => {
    // 影響を受けるのは次回起動時のウィンドウの色だけなので、書き込みに失敗しても
    // いまの画面は何も変わらない。
    rememberWindowColorScheme(colorScheme).catch(() => undefined);
  }, [colorScheme]);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    // 携帯がサーバー越しにお気に入りを付け外しした（棚では読書位置も届く）。同じハートを
    // 押したときと同じ範囲を読み直し、棚の画面も読み直させる。
    return subscribeTauriEvent<null>("favorites-changed", () => {
      void invalidateWorkFlagViews(queryClient);
      void invalidateShelf(queryClient);
    });
  }, [queryClient]);
  useEffect(() => {
    let disposed = false;
    let dispose: (() => void) | undefined;
    // ネイティブ側の登録は、後始末 (effect のやり直しを含む) より後に終わることがある。
    // 遅れて届いた listener も解除して、閉じる前の確認が積み重ならないようにする。
    installCloseGuard(confirmDiscardOnClose).then((fn) => {
      if (disposed) fn();
      else dispose = fn;
    }).catch(() => undefined);
    return () => {
      disposed = true;
      dispose?.();
    };
  }, []);
  return (
    <WorkspaceProvider>
      <AppFrame>
        {/* 一度表示した Suspense の境界を、経路をまたいで使い続ける。経路のエラーは pathname ごとに
            リセットされるが、分割した bundle を待つ遷移では、fallback を一瞬出さずに
            いまの画面を残せる。 */}
        <Suspense fallback={<RouteFallback />}>
          <AppErrorBoundary key={pathname}><CurrentRoute /></AppErrorBoundary>
        </Suspense>
      </AppFrame>
    </WorkspaceProvider>
  );
}

export default function App() {
  return <AppRouter confirmNavigation={confirmDiscardOnNavigation}><AppContent /></AppRouter>;
}
