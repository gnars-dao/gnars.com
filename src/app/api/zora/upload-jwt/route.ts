import {
  enforceRateLimit,
  readJsonBody,
  RequestSecurityError,
  requestSecurityResponse,
  verifyWalletAuthorization,
} from "@/lib/server/request-security";
import { getZoraServerApiKey } from "@/lib/zora-server-key";
import { ZORA_UPLOAD_JWT_PATH } from "@/lib/zora-upload";

const ZORA_API = "https://api-sdk.zora.engineering";

/**
 * Mints a short-lived Zora IPFS upload JWT for the signed-in wallet, so coin
 * creation can upload media and metadata without a Zora key in the browser.
 * The key stays here; only the per-creator JWT (about 1 h) is returned.
 */
export async function POST(request: Request) {
  try {
    await enforceRateLimit(request, {
      scope: "zora-upload-jwt-ip",
      limit: 30,
      windowSeconds: 3600,
    });
    const body = (await readJsonBody(request, 8_000)) as { authorization?: unknown } | null;
    const wallet = await verifyWalletAuthorization({
      authorization: body?.authorization,
      method: "POST",
      path: ZORA_UPLOAD_JWT_PATH,
      payload: {},
    });
    await enforceRateLimit(request, {
      scope: "zora-upload-jwt-wallet",
      subject: wallet,
      limit: 10,
      windowSeconds: 3600,
    });
    const key = getZoraServerApiKey();
    if (!key) throw new RequestSecurityError(503, "Coin uploads are not configured.");
    const response = await fetch(`${ZORA_API}/createUploadJWT`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-key": key },
      body: JSON.stringify({ creatorAddress: wallet }),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (!response.ok) throw new RequestSecurityError(502, "Failed to authorize upload.");
    const result = (await response.json().catch(() => null)) as {
      createUploadJwtFromApiKey?: unknown;
    } | null;
    const jwt = result?.createUploadJwtFromApiKey;
    if (typeof jwt !== "string" || jwt.length === 0) {
      throw new RequestSecurityError(502, "Invalid upload authorization response.");
    }
    return Response.json({ jwt }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return requestSecurityResponse(error);
  }
}
