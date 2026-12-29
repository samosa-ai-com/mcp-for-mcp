import { AdminPasswordSection } from "./AdminPasswordSection";
import { AdminPatsSection } from "./AdminPatsSection";
import { BackupSection } from "./BackupSection";
import { GatewaySettingsSection } from "./GatewaySettingsSection";
import { SecretsVaultSection } from "./SecretsVaultSection";

export default function SettingsPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">
          Secrets &amp; Settings
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage write-only vault credentials, network &amp; TLS bindings, admin
          authentication, and declarative backups.
        </p>
      </div>

      <SecretsVaultSection />
      <GatewaySettingsSection />
      <AdminPasswordSection />
      <AdminPatsSection />
      <BackupSection />
    </div>
  );
}
