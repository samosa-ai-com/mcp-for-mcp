/* eslint-disable react-refresh/only-export-components */
import { lazy, Suspense, type ComponentType, type ReactNode } from "react";
import { createBrowserRouter, Navigate, type RouteObject } from "react-router-dom";
import { Skeleton } from "@/components/ui/skeleton";

const AppShell = lazy(() => import("@/features/shell"));
const SetupPage = lazy(() => import("@/features/setup"));
const DashboardPage = lazy(() => import("@/features/dashboard"));
const ServersPage = lazy(() => import("@/features/servers"));
const ImporterPage = lazy(() => import("@/features/importer"));
const ToolsPage = lazy(() => import("@/features/tools"));
const ClientsPage = lazy(() => import("@/features/clients"));
const SnippetsPage = lazy(() => import("@/components/snippets"));
const LogsPage = lazy(() => import("@/features/logs"));
const SettingsPage = lazy(() => import("@/features/settings"));

function RouteFallback() {
  return (
    <div className="space-y-4 p-6">
      <Skeleton className="h-7 w-48" />
      <Skeleton className="h-32 w-full" />
    </div>
  );
}

function withSuspense(Component: ComponentType): ReactNode {
  return (
    <Suspense fallback={<RouteFallback />}>
      <Component />
    </Suspense>
  );
}

export const routes: RouteObject[] = [
  {
    path: "/setup",
    element: withSuspense(SetupPage),
  },
  {
    path: "/",
    element: withSuspense(AppShell),
    children: [
      {
        index: true,
        element: withSuspense(DashboardPage),
      },
      {
        path: "servers",
        element: withSuspense(ServersPage),
      },
      {
        path: "import",
        element: withSuspense(ImporterPage),
      },
      {
        path: "tools",
        element: withSuspense(ToolsPage),
      },
      {
        path: "clients",
        element: withSuspense(ClientsPage),
      },
      {
        path: "snippets",
        element: withSuspense(SnippetsPage),
      },
      {
        path: "logs",
        element: withSuspense(LogsPage),
      },
      {
        path: "settings/*",
        element: withSuspense(SettingsPage),
      },
    ],
  },
  {
    path: "*",
    element: <Navigate to="/" replace />,
  },
];

export const router = createBrowserRouter(routes);
