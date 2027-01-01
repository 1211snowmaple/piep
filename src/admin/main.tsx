import { keepFocusWhileBusy, keepMenuFocus } from "@/lib/menuFocus";
import React from "react";
import { createRoot } from "react-dom/client";
import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { Notifications } from "@mantine/notifications";
import { QueryClientProvider } from "@tanstack/react-query";
import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import { cssVariablesResolver, theme } from "@/theme";
import { applyProviderBrandColors } from "@shared/brand/providers";
import "@shared/design/tokens.css";
import "@shared/design/message.css";
import "@/styles/app.css";
import "@/styles/server.css";
import "./admin.css";
import { adminQueryClient } from "./queryClient";
import { AdminApp } from "./AdminApp";

const container = document.getElementById("root");
if (!container) throw new Error("#root element was not found");

applyProviderBrandColors(document.documentElement);
keepMenuFocus();
keepFocusWhileBusy();
createRoot(container).render(
  <React.StrictMode>
    <MantineProvider cssVariablesResolver={cssVariablesResolver} theme={theme} defaultColorScheme="auto">
      <QueryClientProvider client={adminQueryClient}>
        <ModalsProvider labels={{ confirm: "実行", cancel: "キャンセル" }}>
          <AdminApp />
          <Notifications position="top-right" containerWidth={360} limit={3} zIndex={3000} />
        </ModalsProvider>
      </QueryClientProvider>
    </MantineProvider>
  </React.StrictMode>,
);
