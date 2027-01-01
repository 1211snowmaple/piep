import React from "react";
import { createRoot } from "react-dom/client";
import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { Notifications } from "@mantine/notifications";
import { QueryClientProvider } from "@tanstack/react-query";
import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "@mantine/spotlight/styles.css";
import App from "@/App";
import { applyStoredDensity } from "@/lib/density";
import { keepFocusWhileBusy, keepMenuFocus } from "@/lib/menuFocus";
import { queryClient } from "@/lib/queryClient";
import { isTauriRuntime } from "@/services/dbApi";
import { initializeIpc } from "@/services/ipc";
import { showStartupFailure, waitForLibrary } from "@/services/startupApi";
import { cssVariablesResolver, theme } from "@/theme";
import { applyProviderBrandColors } from "@shared/brand/providers";
import "@shared/design/tokens.css";
import "@shared/design/reader.css";
import "@shared/design/content-blocks.css";
import "@shared/design/work-card.css";
import "@shared/design/entity-card.css";
import "@shared/design/message.css";
import "@/styles/app.css";
import "@/styles/window-shapes.css";
import "@/styles/motion.css";

const container = document.getElementById("root");

if (!container) throw new Error("#root element was not found");

applyStoredDensity();
keepMenuFocus();
keepFocusWhileBusy();
applyProviderBrandColors(document.documentElement);
initializeIpc(isTauriRuntime());

// アプリの最初の問い合わせにはライブラリが要るので、開くまで index.html の起動画面を
// 残す。描画がその画面を置き換える。
waitForLibrary().then(() => {
  createRoot(container).render(
    <React.StrictMode>
      <MantineProvider cssVariablesResolver={cssVariablesResolver} theme={theme} defaultColorScheme="auto">
        <QueryClientProvider client={queryClient}>
          <ModalsProvider labels={{ confirm: "実行", cancel: "キャンセル" }}>
            <App />
            <Notifications position="top-right" containerWidth={360} notificationMaxHeight="min(220px, calc(100dvh - 32px))" limit={3} zIndex={3000} />
          </ModalsProvider>
        </QueryClientProvider>
      </MantineProvider>
    </React.StrictMode>,
  );
}).catch(showStartupFailure);
