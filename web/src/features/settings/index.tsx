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
          Secrets and settings
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage secrets, network and TLS settings, admin sign-in, and backups.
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
