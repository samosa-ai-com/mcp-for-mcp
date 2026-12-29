import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClientError, api, parseApiErrorResponse } from "./api";

describe("api client and error parsing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses canonical ErrorEnvelopeDTO and surfaces CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API", () => {
    const err = parseApiErrorResponse(403, {
      error: {
        code: "CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API",
        message: "Client bearer tokens cannot access the admin API",
        details: { plane: "control" },
      },
    });

    expect(err).toBeInstanceOf(ApiClientError);
    expect(err.status).toBe(403);
    expect(err.code).toBe("CLIENT_TOKEN_FORBIDDEN_ON_ADMIN_API");
    expect(err.isClientTokenForbidden).toBe(true);
    expect(err.isLanPasswordRequired).toBe(false);
    expect(err.isUnauthenticated).toBe(false);
    expect(err.details).toEqual({ plane: "control" });
  });

  it("sends credentials: include and parses JSON responses", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ authenticated: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await api.get<{ authenticated: boolean }>("/api/v1/auth/status");

    expect(res.authenticated).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/auth/status",
      expect.objectContaining({
        method: "GET",
        credentials: "include",
      })
    );
  });

  it("throws ApiClientError on non-2xx JSON error envelope", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "LAN_PASSWORD_REQUIRED",
            message: "Admin password required in LAN mode",
            details: {},
          },
        }),
        {
          status: 403,
          headers: { "content-type": "application/json" },
        }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.get("/api/v1/servers")).rejects.toMatchObject({
      status: 403,
      code: "LAN_PASSWORD_REQUIRED",
      isLanPasswordRequired: true,
    });
  });
});
