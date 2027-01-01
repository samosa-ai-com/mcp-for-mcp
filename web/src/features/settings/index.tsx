import { useContext, useEffect, useRef } from "react";
import {
  Link,
  Navigate,
  NavLink,
  UNSAFE_DataRouterContext,
  useBlocker,
  useLocation,
} from "react-router-dom";
import { cn } from "@/lib/utils";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { AdminPasswordSection } from "./AdminPasswordSection";
import { AdminPatsSection } from "./AdminPatsSection";
import { BackupSection } from "./BackupSection";
import { GatewaySettingsSection } from "./GatewaySettingsSection";
import { SecretsVaultSection } from "./SecretsVaultSection";
import { useSettingsDraftMeta } from "./draft";
import { SettingsDraftProvider } from "./draft-provider";

const SETTINGS_SECTIONS = [
  { id: "secrets", label: "Secrets" },
  { id: "network", label: "Network" },
  { id: "password", label: "Admin password" },
  { id: "api-tokens", label: "API tokens" },
  { id: "backup", label: "Backup" },
] as const;

type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];

function getSectionFromPath(pathname: string): SettingsSectionId | null {
  const match = /^\/settings(?:\/(.*))?$/.exec(pathname);
  if (!match) return null;
  const raw = (match[1] ?? "").replace(/\/+$/, "");
  const section = SETTINGS_SECTIONS.find((item) => item.id === raw);
  return section?.id ?? null;
}

function DataRouterLeaveBlocker({ dirty }: { dirty: boolean }) {
  const { clearDraftKey } = useSettingsDraftMeta();
  const blocker = useBlocker(
    ({ nextLocation }) => dirty && !nextLocation.pathname.startsWith("/settings")
  );

  return (
    <ConfirmDialog
      open={blocker.state === "blocked"}
      title="Discard unsaved settings?"
      confirmLabel="Leave without saving"
      onCancel={() => blocker.reset?.()}
      onConfirm={() => {
        clearDraftKey("network");
        blocker.proceed?.();
      }}
    >
      Your unsaved Network settings changes will be lost if you leave this page.
    </ConfirmDialog>
  );
}

function SettingsRouteLeaveGuard() {
  const { hasDirtyDraft } = useSettingsDraftMeta();
  const inDataRouter = Boolean(useContext(UNSAFE_DataRouterContext));

  useEffect(() => {
    if (!hasDirtyDraft) return;
    function handleBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [hasDirtyDraft]);

  if (!inDataRouter) return null;
  return <DataRouterLeaveBlocker dirty={hasDirtyDraft} />;
}

export default function SettingsPage() {
  const location = useLocation();
  const section = getSectionFromPath(location.pathname);
  const navRef = useRef<HTMLElement | null>(null);

  // The section links scroll sideways on small screens: keep the open one in view.
  useEffect(() => {
    const nav = navRef.current;
    const link = nav?.querySelector<HTMLElement>("[aria-current=page]");
    if (!nav || !link) return;
    nav.scrollLeft = link.offsetLeft - (nav.clientWidth - link.offsetWidth) / 2;
  }, [section]);

  if (!section) {
    return <Navigate to="/settings/secrets" replace />;
  }

  return (
    <SettingsDraftProvider>
      <SettingsRouteLeaveGuard />
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Manage secrets, network access, admin sign-in, tokens, and backups.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[200px_minmax(0,1fr)] lg:grid-rows-[auto_1fr] lg:gap-x-8 lg:gap-y-3">
          <nav
            ref={navRef}
            aria-label="Settings sections"
            className="relative flex min-w-0 gap-2 overflow-x-auto overflow-y-hidden shadow-[inset_0_-1px_0_var(--border)] lg:flex-col lg:gap-1 lg:overflow-visible lg:shadow-none"
          >
            {SETTINGS_SECTIONS.map(({ id, label }) => (
              <NavLink
                key={id}
                to={`/settings/${id}`}
                end
                className={({ isActive }) =>
                  cn(
                    "inline-flex min-h-10 shrink-0 items-center whitespace-nowrap border-b-2 border-transparent px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-9 lg:rounded-md lg:border-b-0",
                    isActive
                      ? "border-primary text-foreground lg:bg-accent lg:text-accent-foreground"
                      : "text-muted-foreground hover:text-foreground lg:hover:bg-muted"
                  )
                }
              >
                {label}
              </NavLink>
            ))}
          </nav>

          <div className="min-w-0 lg:col-start-2 lg:row-span-2 lg:row-start-1">
            {section === "secrets" && <SecretsVaultSection />}
            {section === "network" && <GatewaySettingsSection />}
            {section === "password" && <AdminPasswordSection />}
            {section === "api-tokens" && <AdminPatsSection />}
            {section === "backup" && <BackupSection />}
          </div>

          <Link
            to="/setup"
            className="inline-flex min-h-10 items-center justify-self-start rounded-sm text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 lg:col-start-1 lg:row-start-2 lg:mx-3 lg:self-start"
          >
            Open the setup wizard
          </Link>
        </div>
      </div>
    </SettingsDraftProvider>
  );
}
