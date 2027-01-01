import { ApiClientError, type ApiSchemas } from "@/lib/api";

export type SecretListResponseDTO = ApiSchemas["SecretListResponseDTO"];
export type SecretSummaryDTO = ApiSchemas["SecretSummaryDTO"];
export type VaultHealthDTO = ApiSchemas["VaultHealthDTO"];
export type SecretPutRequest = ApiSchemas["SecretPutRequest"];
export type SecretPutResponse = ApiSchemas["SecretPutResponse"];
export type SecretBulkEnvRequest = ApiSchemas["SecretBulkEnvRequest"];
export type SecretBulkEnvResponse = ApiSchemas["SecretBulkEnvResponse"];
export type SecretDeleteResponse = ApiSchemas["SecretDeleteResponse"];

export type SettingsResponseDTO = ApiSchemas["SettingsResponseDTO"];
export type SettingsPatchRequest = ApiSchemas["SettingsPatchRequest"];

export type AuthStatusResponse = ApiSchemas["AuthStatusResponse"];
export type AdminPasswordSetRequest = ApiSchemas["AdminPasswordSetRequest"];
export type AdminPasswordSetResponse = ApiSchemas["AdminPasswordSetResponse"];
export type AdminPasswordClearRequest = ApiSchemas["AdminPasswordClearRequest"];
export type AdminPasswordClearResponse = ApiSchemas["AdminPasswordClearResponse"];

export type BackupImportRequest = ApiSchemas["BackupImportRequest"];
export type BackupImportResponse = ApiSchemas["BackupImportResponse"];

export interface DotenvPreview {
  validNames: string[];
  invalidLines: number;
}

export interface NetworkDraft {
  bindHost: string;
  bindPort: string;
  lanMode: boolean;
  allowedHosts: string[];
  allowedOrigins: string[];
  tlsEnabled: boolean;
  tlsCertPath: string;
  tlsKeyPath: string;
}

export function networkDraftFromSettings(
  data: SettingsResponseDTO
): NetworkDraft {
  return {
    bindHost: data.bind_host,
    bindPort: String(data.bind_port),
    lanMode: data.lan_mode_enabled,
    allowedHosts: data.allowed_hosts,
    allowedOrigins: data.allowed_origins,
    tlsEnabled: data.tls_enabled,
    tlsCertPath: data.tls_cert_path ?? "",
    tlsKeyPath: data.tls_key_path ?? "",
  };
}

function areStringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function areNetworkDraftsEqual(
  a: NetworkDraft,
  b: NetworkDraft
): boolean {
  return (
    a.bindHost === b.bindHost &&
    a.bindPort === b.bindPort &&
    a.lanMode === b.lanMode &&
    a.tlsEnabled === b.tlsEnabled &&
    a.tlsCertPath === b.tlsCertPath &&
    a.tlsKeyPath === b.tlsKeyPath &&
    areStringArraysEqual(a.allowedHosts, b.allowedHosts) &&
    areStringArraysEqual(a.allowedOrigins, b.allowedOrigins)
  );
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseDotenvPreview(text: string): DotenvPreview {
  const validNames: string[] = [];
  let invalidLines = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trim()
      : trimmed;

    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) {
      invalidLines += 1;
      continue;
    }
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!ENV_KEY_PATTERN.test(key)) {
      invalidLines += 1;
      continue;
    }
    validNames.push(key);
  }

  return { validNames, invalidLines };
}

export function formatErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) {
    if (err.status === 429 || err.code === "RATE_LIMITED") {
      const retryAfter = err.details.retry_after_s;
      if (typeof retryAfter === "number" && retryAfter > 0) {
        return `Rate limited: ${err.message} (retry in ${Math.ceil(retryAfter)}s)`;
      }
      return `Rate limited: ${err.message}`;
    }
    return err.message || fallback;
  }
  if (err instanceof Error) {
    return err.message || fallback;
  }
  return fallback;
}

export async function downloadBackupFromApi(
  url: string,
  fallbackFilename: string
): Promise<void> {
  const response = await fetch(url, {
    method: "GET",
    credentials: "include",
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new ApiClientError(
      response.status,
      `HTTP_${response.status}`,
      text || `Download failed with status ${response.status}`
    );
  }
  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") ?? "";
  const match = /filename="?([^";]+)"?/i.exec(disposition);
  const filename = match?.[1] ?? fallbackFilename;

  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
