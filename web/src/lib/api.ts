import type { components, paths } from "./api-types";

export type ApiPaths = paths;
export type ApiSchemas = components["schemas"];

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.details = details;
  }

  get isClientTokenForbidden(): boolean {
    return (
      this.status === 403 &&
      this.code === "CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API"
    );
  }

  get isLanPasswordRequired(): boolean {
    return this.status === 403 && this.code === "LAN_PASSWORD_REQUIRED";
  }

  get isUnauthenticated(): boolean {
    return (
      this.status === 401 ||
      this.code === "UNAUTHENTICATED" ||
      this.code === "SESSION_EXPIRED" ||
      this.code === "INVALID_CREDENTIALS"
    );
  }
}

export interface ApiRequestOptions extends Omit<RequestInit, "body"> {
  body?: unknown;
  query?: Record<string, string | number | boolean | null | undefined>;
}

function buildUrl(
  path: string,
  query?: Record<string, string | number | boolean | null | undefined>
): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      params.set(key, String(value));
    }
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export function parseApiErrorResponse(
  status: number,
  rawBody: unknown,
  fallbackText?: string
): ApiClientError {
  if (
    rawBody &&
    typeof rawBody === "object" &&
    "error" in rawBody &&
    rawBody.error &&
    typeof rawBody.error === "object"
  ) {
    const err = rawBody.error as Record<string, unknown>;
    const code =
      typeof err.code === "string" && err.code.length > 0
        ? err.code
        : `HTTP_${status}`;
    const message =
      typeof err.message === "string" && err.message.length > 0
        ? err.message
        : fallbackText || `Request failed with status ${status}`;
    const details =
      err.details && typeof err.details === "object"
        ? (err.details as Record<string, unknown>)
        : {};
    return new ApiClientError(status, code, message, details);
  }

  return new ApiClientError(
    status,
    `HTTP_${status}`,
    fallbackText || `Request failed with status ${status}`,
    {}
  );
}

export async function apiRequest<T = unknown>(
  path: string,
  options: ApiRequestOptions = {}
): Promise<T> {
  const { body, query, headers: customHeaders, ...rest } = options;
  const url = buildUrl(path, query);
  const headers = new Headers(customHeaders);

  let serializedBody: BodyInit | undefined;
  if (body !== undefined) {
    if (
      typeof body === "string" ||
      body instanceof FormData ||
      body instanceof URLSearchParams ||
      body instanceof Blob
    ) {
      serializedBody = body;
    } else {
      if (!headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      serializedBody = JSON.stringify(body);
    }
  }

  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }

  const response = await fetch(url, {
    ...rest,
    headers,
    body: serializedBody,
    credentials: "include",
  });

  if (response.status === 204) {
    return undefined as T;
  }

  const contentType = response.headers.get("content-type") ?? "";
  const isJson = contentType.includes("application/json");

  if (!response.ok) {
    if (isJson) {
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      throw parseApiErrorResponse(
        response.status,
        parsed,
        response.statusText
      );
    }
    const text = await response.text().catch(() => "");
    throw parseApiErrorResponse(
      response.status,
      null,
      text || response.statusText
    );
  }

  if (isJson) {
    return (await response.json()) as T;
  }
  return (await response.text()) as T;
}

export const api = {
  get<T = unknown>(path: string, options?: Omit<ApiRequestOptions, "method" | "body">): Promise<T> {
    return apiRequest<T>(path, { ...options, method: "GET" });
  },
  post<T = unknown>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, "method" | "body">): Promise<T> {
    return apiRequest<T>(path, { ...options, method: "POST", body });
  },
  put<T = unknown>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, "method" | "body">): Promise<T> {
    return apiRequest<T>(path, { ...options, method: "PUT", body });
  },
  patch<T = unknown>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, "method" | "body">): Promise<T> {
    return apiRequest<T>(path, { ...options, method: "PATCH", body });
  },
  delete<T = unknown>(path: string, options?: Omit<ApiRequestOptions, "method" | "body">): Promise<T> {
    return apiRequest<T>(path, { ...options, method: "DELETE" });
  },
};
