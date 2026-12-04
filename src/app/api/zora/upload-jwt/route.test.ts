import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequestSecurityError } from "@/lib/server/request-security";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  verifyWalletAuthorization: vi.fn(),
  enforceRateLimit: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/rpc", () => ({ serverPublicClient: {} }));
vi.mock("@/lib/server/request-security", async () => ({
  ...(await vi.importActual("@/lib/server/request-security")),
  verifyWalletAuthorization: mocks.verifyWalletAuthorization,
  enforceRateLimit: mocks.enforceRateLimit,
}));

const wallet = `0x${"a".repeat(40)}`;
const SECRET = "test-only-zora-secret";
const request = () =>
  new Request("https://gnars.com/api/zora/upload-jwt", {
    method: "POST",
    body: JSON.stringify({ authorization: { signature: "0x1" } }),
  });

describe("POST /api/zora/upload-jwt", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("ZORA_API_KEY", SECRET);
    vi.stubEnv("NEXT_PUBLIC_ZORA_API_KEY", "");
    mocks.verifyWalletAuthorization.mockResolvedValue(wallet);
    mocks.enforceRateLimit.mockResolvedValue(undefined);
    fetchMock.mockResolvedValue(
      Response.json({ createUploadJwtFromApiKey: "upload-jwt-for-wallet" }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("returns only the per-creator JWT, minted with the server key for the signer", async () => {
    const response = await POST(request());
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ jwt: "upload-jwt-for-wallet" });
    expect(text).not.toContain(SECRET);
    expect(response.headers.get("Cache-Control")).toBe("no-store");

    expect(mocks.verifyWalletAuthorization).toHaveBeenCalledWith({
      authorization: { signature: "0x1" },
      method: "POST",
      path: "/api/zora/upload-jwt",
      payload: {},
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api-sdk.zora.engineering/createUploadJWT");
    expect(init.headers["api-key"]).toBe(SECRET);
    expect(JSON.parse(init.body)).toEqual({ creatorAddress: wallet });
    expect(mocks.enforceRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: "zora-upload-jwt-wallet", subject: wallet }),
    );
  });

  it("falls back to the legacy NEXT_PUBLIC key until Vercel is updated", async () => {
    vi.stubEnv("ZORA_API_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_ZORA_API_KEY", "legacy-secret");
    await POST(request());
    expect(fetchMock.mock.calls[0]![1].headers["api-key"]).toBe("legacy-secret");
  });

  it("rejects an unsigned request without calling Zora", async () => {
    mocks.verifyWalletAuthorization.mockRejectedValue(
      new RequestSecurityError(401, "Signed wallet request is required."),
    );
    const response = await POST(request());
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 429 when rate limited", async () => {
    mocks.enforceRateLimit.mockRejectedValue(
      new RequestSecurityError(429, "Too many requests. Try again later.", 60),
    );
    const response = await POST(request());
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 503 when no key is configured", async () => {
    vi.stubEnv("ZORA_API_KEY", "");
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 502, never leaking the key, when Zora fails or returns no JWT", async () => {
    fetchMock.mockResolvedValueOnce(new Response(`bad key ${SECRET}`, { status: 500 }));
    const failed = await POST(request());
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain(SECRET);

    fetchMock.mockResolvedValueOnce(Response.json({}));
    expect((await POST(request())).status).toBe(502);
  });
});
